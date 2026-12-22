"""Run inside a separate client container, never inside the Converter container."""
import argparse
import hashlib
import json
from pathlib import Path
import socket
import struct
import time

from ..protocol import FORMATS, FRAME_LIMIT, MAGIC, decode_answer


def receive(connection, started, deadline):
    answer = bytearray()
    while True:
        connection.settimeout(max(0.001, deadline - (time.monotonic() - started)))
        chunk = connection.recv(65536)
        if not chunk:
            break
        answer.extend(chunk)
        if len(answer) > FRAME_LIMIT:
            raise AssertionError('answer exceeds frame ceiling')
    elapsed = time.monotonic() - started
    if elapsed > deadline:
        raise AssertionError(f'wall deadline: {elapsed:.3f}s > {deadline}s')
    return decode_answer(answer), elapsed


def request(path, format, name, body, deadline=31):
    started = time.monotonic()
    name = name.encode()
    header = MAGIC + b'\1' + bytes((next(code for code, value in FORMATS.items() if value == format),)) + struct.pack('>H', len(name)) + name + struct.pack('>I', len(body))
    with socket.socket(socket.AF_UNIX) as connection:
        connection.settimeout(deadline)
        connection.connect(path)
        connection.sendall(header + body)
        return receive(connection, started, deadline)


def check(result, expected):
    if isinstance(expected, str):
        if result != expected:
            raise AssertionError(f'expected {expected}, received {result if isinstance(result, str) else "converted"}')
    elif isinstance(expected, dict):
        if isinstance(result, str):
            raise AssertionError(f'expected correct conversion, received {result}')
        observed = [dict(key=key, title=title, extension=extension, bytes=len(text.encode()), sha256=hashlib.sha256(text.encode()).hexdigest()) for key, title, extension, text in result]
        if observed != expected['artifacts']:
            raise AssertionError('artifact identities, lengths or independent CSV hashes differ')
    elif result != [tuple(artifact) for artifact in expected]:
        raise AssertionError('converted artifacts differ from independently specified golden')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('directory', type=Path)
    parser.add_argument('--socket', default='/run/moat8-converter/converter.sock')
    parser.add_argument('--case', action='append', help='exact case ID; repeat to select cases')
    args = parser.parse_args()
    manifest = json.loads((args.directory / 'manifest.json').read_text())
    known = {case['id'] for case in manifest['cases']}
    if not known:
        parser.error('manifest contains no corpus cases')
    unknown = set(args.case or []) - known
    if unknown:
        parser.error(f'unknown case IDs: {", ".join(sorted(unknown))}')
    normal = manifest['normal']
    normal_body = (args.directory / normal['path']).read_bytes()
    failures = []
    for case in manifest['cases']:
        if args.case and case['id'] not in args.case:
            continue
        try:
            body = (args.directory / case['path']).read_bytes()
            if hashlib.sha256(body).hexdigest() != case['sha256']:
                raise AssertionError('generated input hash mismatch')
            result, elapsed = request(args.socket, case['format'], case['name'], body, case['deadline'])
            check(result, case['expected'])
            check(request(args.socket, normal['format'], normal['name'], normal_body)[0], normal['expected'])
            print(json.dumps({'case': case['id'], 'rule': case['rule'], 'result': 'PASS', 'seconds': round(elapsed, 3), 'next_request': 'PASS'}), flush=True)
        except Exception as error:
            failures.append(case['id'])
            print(json.dumps({'case': case['id'], 'result': 'FAIL', 'error': str(error)}), flush=True)
            # A refusal mismatch must not skip the liveness check.
            try:
                check(request(args.socket, normal['format'], normal['name'], normal_body)[0], normal['expected'])
                print(json.dumps({'case': case['id'], 'next_request': 'PASS'}), flush=True)
            except Exception as subsequent:
                print(json.dumps({'case': case['id'], 'next_request': 'FAIL', 'error': str(subsequent)}), flush=True)
    if failures:
        raise SystemExit(f'failed cases: {", ".join(failures)}')


if __name__ == '__main__':
    main()
