"""Host-side Docker orchestration. Every socket request originates outside the server."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import time

from .generate import generate
from .security import SAFE_ENV_KEYS, positive_mib

FLAGS = ['--network', 'none', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--user', '10001:10001', '--cpus', '1', '--pids-limit', '16', '--tmpfs', '/dev/shm:ro,noexec,nosuid,nodev,size=64k,mode=0555', '--tmpfs', '/dev/mqueue:ro,noexec,nosuid,nodev,size=64k,mode=0555', '--tmpfs', '/dev/pts:ro,noexec,nosuid,nodev,size=64k,mode=0555', '--sysctl', 'fs.mqueue.queues_max=0']


def docker(*arguments, capture=False):
    result = subprocess.run(['docker', *arguments], check=True, text=True, stdout=subprocess.PIPE if capture else None)
    return result.stdout if capture else None


def inspect(name, memory_mib):
    detail = json.loads(docker('inspect', name, capture=True))[0]
    host, config = detail['HostConfig'], detail['Config']
    assert host['NetworkMode'] == 'none' and host['ReadonlyRootfs']
    assert host['Memory'] == memory_mib * 1024 * 1024 and host['NanoCpus'] == 1000000000 and host['PidsLimit'] == 16
    assert set(host['CapDrop']) == {'ALL'} and 'no-new-privileges:true' in host['SecurityOpt']
    assert config['User'] == '10001:10001'
    assert host['Sysctls'] == {'fs.mqueue.queues_max': '0'}
    assert set(host['Tmpfs']) == {'/dev/shm', '/dev/mqueue', '/dev/pts'}
    assert all('ro,' in value and 'noexec' in value and 'nosuid' in value and 'nodev' in value for value in host['Tmpfs'].values())
    assert len(detail['Mounts']) == 1 and detail['Mounts'][0]['Destination'] == '/run/moat8-converter' and detail['Mounts'][0]['Type'] == 'volume'
    keys = [item.split('=', 1)[0] for item in config['Env']]
    assert set(keys) <= SAFE_ENV_KEYS, 'unexpected initial environment key'
    print(json.dumps({'container': name, 'image': detail['Image'], 'network': host['NetworkMode'], 'readonly': True, 'cap_drop': host['CapDrop'], 'security_opt': host['SecurityOpt'], 'memory': host['Memory'], 'cpu': host['NanoCpus'], 'pids': host['PidsLimit'], 'tmpfs': host['Tmpfs'], 'sysctls': host['Sysctls'], 'environment_keys': keys}), flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('directory', type=Path)
    parser.add_argument('--image', required=True)
    parser.add_argument('--stage', choices=('pre-hardening', 'final'), required=True)
    parser.add_argument('--case', action='append')
    parser.add_argument('--memory-mib', type=positive_mib, default=1152, help='container memory ceiling in MiB')
    parser.add_argument('--as-mib', type=positive_mib, default=512, help='expected image child AS ceiling in MiB; does not change it')
    args = parser.parse_args()
    directory = args.directory.resolve()
    generate(directory)
    project = f'moat8-corpus-{os.getpid()}-{time.time_ns()}'
    volume = project + '-socket'
    names = []
    failed = False
    docker('volume', 'create', volume)
    def start(suffix, command=()):
        name = project + suffix
        names.append(name)
        docker('run', '-d', '--name', name, *FLAGS, '--memory', f'{args.memory_mib}m', '-e', 'CONVERTER_CHILDREN=2', '-v', f'{volume}:/run/moat8-converter', args.image, *command)
        inspect(name, args.memory_mib)
        for _ in range(200):
            result = subprocess.run(['docker', 'exec', name, 'python', '-m', 'moat8_converter.health'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            if result.returncode == 0:
                return name
            if json.loads(docker('inspect', name, capture=True))[0]['State']['Running'] is False:
                raise RuntimeError('server exited before socket health check')
            time.sleep(0.05)
        raise TimeoutError('converter socket did not become healthy')
    def client(module, *arguments):
        return subprocess.run(['docker', 'run', '--rm', '--network', 'none', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--user', '10001:10001', '-v', f'{volume}:/run/moat8-converter:ro', '-v', f'{directory}:/corpus:ro', args.image, 'python', '-m', module, *arguments]).returncode
    try:
        converter = start('-converter')
        selected = [item for case in args.case or [] for item in ('--case', case)]
        failed |= client('moat8_converter.corpus.client', '/corpus', *selected) != 0
        logs = docker('logs', converter, capture=True)
        (directory / 'converter.log').write_text(logs)
        # Stop ordinary server before the probe binds the same socket. Its corpus
        # was already tested exclusively through the production entrypoint.
        docker('stop', '--time', '1', converter)
        probe = start('-probe', ('python', '-m', 'moat8_converter.corpus.probe'))
        failed |= client('moat8_converter.corpus.security', '--stage', args.stage, '--as-mib', str(args.as_mib)) != 0
        (directory / 'probe.log').write_text(docker('logs', probe, capture=True))
    finally:
        for arguments in [('rm', '-f', name) for name in reversed(names)] + [('volume', 'rm', volume)]:
            cleanup = subprocess.run(['docker', *arguments], text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            if cleanup.returncode != 0:
                failed = True
                print(f'cleanup failed: {arguments}: {cleanup.stderr.strip()}', file=sys.stderr)
    if failed:
        raise SystemExit('corpus/security assertions failed')


if __name__ == '__main__':
    main()
