"""External client assertions, with additional mandatory assertions in final mode."""
import argparse
import errno
import json
import socket
import struct
import time

from .client import receive, request
from ..protocol import FORMATS, MAGIC

# GPG_KEY is the public release-signing fingerprint in the pinned Python base image.
SAFE_ENV_KEYS = {'PATH', 'HOME', 'HOSTNAME', 'LANG', 'GPG_KEY', 'PYTHON_VERSION', 'PYTHON_SHA256', 'PYTHONDONTWRITEBYTECODE', 'PYTHONUNBUFFERED', 'CONVERTER_CHILDREN', 'CONVERTER_SOCKET_PATH'}


def positive_mib(value):
    try:
        number = int(value)
    except ValueError:
        raise argparse.ArgumentTypeError('must be a positive integer MiB value') from None
    if number <= 0:
        raise argparse.ArgumentTypeError('must be a positive integer MiB value')
    return number


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--socket', default='/run/moat8-converter/converter.sock')
    parser.add_argument('--stage', choices=('pre-hardening', 'final'), required=True)
    parser.add_argument('--as-mib', type=positive_mib, default=512, help='expected image child AS ceiling in MiB; does not change it')
    args = parser.parse_args()
    def probe(body):
        result = request(args.socket, 'odt', 'probe.odt', body)[0]
        if isinstance(result, str):
            raise AssertionError(f'probe refused: {result}')
        return json.loads(result[0][3])
    with socket.socket(socket.AF_UNIX) as held:
        started = time.monotonic()
        held.settimeout(31)
        held.connect(args.socket)
        code = next(code for code, format in FORMATS.items() if format == 'odt')
        held.sendall(MAGIC + b'\1' + bytes((code,)) + struct.pack('>HI', 0, 4) + b'hold')
        time.sleep(0.3)
        result = probe(b'probe')
        held.sendall(b'\0')
        held_result = receive(held, started, 31)[0]
        if isinstance(held_result, str):
            raise AssertionError(f'held sibling refused: {held_result}')
        sibling = json.loads(held_result[0][3])['held_pid']
    expected_limits = {'AS': [args.as_mib * 1024 * 1024] * 2, 'CPU': [20] * 2, 'FSIZE': [0] * 2, 'NOFILE': [16] * 2, 'CORE': [0] * 2}
    failures = []
    def require(condition, message):
        if not condition:
            failures.append(message)
    require(result['python_environment_keys'] == [], 'child Python environment is not empty')
    keys = result['initial_kernel_environment_keys']
    require(set(keys) <= SAFE_ENV_KEYS, 'original kernel environment has unexpected keys (not claimed empty)')
    require(result['child_kernel_environment_access'] in ({'unreadable_errno': errno.EACCES}, {'unreadable_errno': errno.EPERM}), 'child original kernel environment unexpectedly readable')
    require(result['limits'] == expected_limits, 'production child resource ceilings differ')
    require(result['dumpable'] == 0, 'child dumpability differs')
    if args.stage == 'pre-hardening':
        require(result['oom_score_adj'] == '1000', 'child OOM priority differs')
    else:
        require(result['oom_score_adj'] in ({'unreadable_errno': errno.EACCES}, {'unreadable_errno': errno.EPERM}), 'final open denial does not protect proc control files')
    require(all(code in (errno.EROFS, errno.EACCES, errno.EPERM, errno.ENOENT) for code in result['writes'].values()), 'a non-socket-volume path admits file creation')
    require(result['mq_open_errno'] in (errno.ENOSPC, errno.EACCES, errno.EPERM, errno.EROFS), 'POSIX message queue creates writable kernel IPC')
    require(result['pty_errno'] in (errno.EACCES, errno.EPERM, errno.EROFS, errno.ENOSPC, errno.ENOENT), 'a pseudo-terminal is allocatable')
    require(result['route_errno'] in (errno.ENETUNREACH, errno.EACCES, errno.EPERM), 'network connect was not denied/no-route')
    for pid in (result['parent'], sibling):
        require(result['proc_mem_errno'].get(str(pid)) in (errno.EACCES, errno.EPERM), f'child can open /proc/{pid}/mem or target was not observed')
    if args.stage == 'final':
        require(result['socket_errno'] in (errno.EACCES, errno.EPERM), 'mandatory final socket() syscall denial missing')
        require(result['socket_volume_errno'] in (errno.EACCES, errno.EPERM, errno.EROFS), 'mandatory final child Landlock denial missing on socket volume')
        require(result['readonly_open_errno'] in (errno.EACCES, errno.EPERM), 'mandatory final open syscall denial missing')
        try:
            require(probe(b'exec')['exec_errno'] in (errno.EACCES, errno.EPERM), 'mandatory final execve denial missing')
        except AssertionError as error:
            failures.append(f'mandatory final execve denial missing: {error}')
    else:
        require(result['socket_volume_errno'] == 0, 'pre-hardening socket-volume exception differs')
    # A fresh request also proves the probe supervisor survived every attempted operation.
    require(probe(b'probe')['python_environment_keys'] == [], 'subsequent probe request failed')
    print(json.dumps({'stage': args.stage, 'observed': result, 'held_sibling': sibling, 'failures': failures, 'deferred_until18': ['socket() syscall denial', 'child filesystem denial on socket volume'] if args.stage == 'pre-hardening' else []}), flush=True)
    if failures:
        raise SystemExit('\n'.join(failures))


if __name__ == '__main__':
    main()
