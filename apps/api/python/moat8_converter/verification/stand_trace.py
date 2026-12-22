"""Collect diagnostic strace child syscall sets, grouped by serial request order.

Tracing timings/RSS are diagnostic only, separate from untraced contained results.
The sole writable path remains the dedicated socket volume.
"""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

from moat8_converter.corpus.run import FLAGS, docker, inspect
from moat8_converter.corpus.security import positive_mib

FORK_PID = re.compile(r'^(?:clone3?|fork|vfork)\(.*\)\s+= (\d+)$', flags=re.MULTILINE)


def summarize(directory, manifest):
    groups = {}
    traces = {int(path.name.split('.')[-1]): path for path in directory.glob('trace.*')}
    parents = [path for path in traces.values() if re.search(r'^listen\(', path.read_text(), flags=re.MULTILINE)]
    assert len(parents) == 1, 'exactly one traced supervisor required'
    parent = parents[0]
    forked = [int(pid) for pid in FORK_PID.findall(parent.read_text())]
    formats = [format for case in manifest['cases'] for format in (case['format'], manifest['normal']['format'])]
    health_count = len(forked) - len(formats)
    assert health_count >= 1
    assert all('exit_group(2)' in traces[pid].read_text() for pid in forked[:health_count]), 'only empty health requests precede the corpus'
    # PR_SET_DUMPABLE=0 intentionally prevents strace from decoding metadata
    # buffers. The client waits for each complete response and its follow-up,
    # so verified fork order identifies format without relaxing dumpability.
    assignments = {int(parent.name.split('.')[-1]): 'supervisor'}
    assignments.update({pid: 'health' for pid in forked[:health_count]})
    assignments.update(zip(forked[health_count:], formats, strict=True))
    assert assignments.keys() == traces.keys(), 'unexpected traced descendant'
    for pid, path in sorted(traces.items()):
        trace = path.read_text()
        group = groups.setdefault(assignments[pid], {'files': [], 'syscalls': set()})
        group['files'].append(path.name)
        group['syscalls'].update(re.findall(r'^([a-z_0-9]+)\(', trace, flags=re.MULTILINE))
    return {format: dict(files=value['files'], syscalls=sorted(value['syscalls'])) for format, value in groups.items()}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('directory', type=Path)
    parser.add_argument('--image', default='moat8-converter:stand17-trace')
    parser.add_argument('--memory-mib', type=positive_mib, default=1536)
    args = parser.parse_args()
    directory = args.directory.resolve()
    traces = directory / 'traces'
    if traces.exists() and any(traces.iterdir()):
        parser.error('use a fresh evidence directory; existing traces must not be mixed with this run')
    project = f'moat8-stand17-trace-{os.getpid()}-{time.time_ns()}'
    name, volume = project + '-server', project + '-socket'
    docker('volume', 'create', volume)
    try:
        docker('run', '-d', '--name', name, *FLAGS, '--memory', f'{args.memory_mib}m', '-e', 'CONVERTER_CHILDREN=2', '-v', f'{volume}:/run/moat8-converter', args.image, 'strace', '-ff', '-qq', '-xx', '-s', '0', '-o', '/run/moat8-converter/trace', 'python', '-m', 'moat8_converter')
        inspect(name, args.memory_mib)
        for _ in range(100):
            if subprocess.run(['docker', 'exec', name, 'python', '-m', 'moat8_converter.health'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0:
                break
            time.sleep(.05)
        else:
            raise TimeoutError('traced server not healthy')
        with open(directory / 'trace-results.jsonl', 'w') as results:
            completed = subprocess.run(['docker', 'run', '--rm', '--network', 'none', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--user', '10001:10001', '-v', f'{volume}:/run/moat8-converter:ro', '-v', f'{directory}:/corpus:ro', args.image, 'python', '-m', 'moat8_converter.corpus.client', '/corpus'], stdout=results)
        traces.mkdir(exist_ok=True)
        # Read trace files through a separate diagnostic process, avoiding host
        # bind mounts or any additional writable path in the server container.
        collect = 'import glob,json; from pathlib import Path; print(json.dumps({Path(p).name:Path(p).read_text() for p in glob.glob("/run/moat8-converter/trace.*")}))'
        for filename, body in json.loads(docker('exec', name, 'python', '-c', collect, capture=True)).items():
            (traces / filename).write_text(body)
        manifest = json.loads((directory / 'manifest.json').read_text())
        summary = summarize(traces, manifest)
        (directory / 'syscalls.json').write_text(json.dumps(summary, indent=2) + '\n')
        (directory / 'traced-converter.log').write_text(docker('logs', name, capture=True))
        print(json.dumps({key: value['syscalls'] for key, value in summary.items()}, indent=2))
        if completed.returncode:
            raise SystemExit('traced corpus expectations failed; retain diagnostic evidence')

    finally:
        original_error = sys.exc_info()[0] is not None
        failures = []
        for arguments in [('rm', '-f', name), ('volume', 'rm', volume)]:
            cleanup = subprocess.run(['docker', *arguments], text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            if cleanup.returncode:
                failures.append(arguments)
                print(f'cleanup failed: {arguments}: {cleanup.stderr.strip()}', file=sys.stderr)
        if failures and not original_error:
            raise RuntimeError(f'trace resource cleanup failed: {failures}')


if __name__ == '__main__':
    main()
