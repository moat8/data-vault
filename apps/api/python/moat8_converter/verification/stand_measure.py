"""Observe real production-image reads and /proc status under unchanged containment.

The extra diagnostic observer reads status fields only; its memory is excluded.
"""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import time

from moat8_converter.corpus.run import FLAGS, docker, inspect
from moat8_converter.corpus.security import positive_mib

OBSERVER = '''import json,os,time
end=time.monotonic()+180
seen={}
while time.monotonic()<end:
 for pid in os.listdir('/proc'):
  if not pid.isdigit():continue
  try:
   with open('/proc/'+pid+'/status') as source:fields=dict(line.split(':',1) for line in source if ':' in line)
   parent=int(fields['PPid'])
   if pid!='1' and parent!=1:continue
   record=seen.setdefault(pid,dict(pid=int(pid),parent=parent))
   for key in ('VmSize','VmPeak','VmRSS','VmHWM'):
    record[key]=max(record.get(key,0),int(fields.get(key,'0 kB').split()[0]))
  except (OSError,KeyError,ValueError):pass
 print(json.dumps(list(seen.values())),flush=True)
 time.sleep(.05)
'''


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('directory', type=Path)
    parser.add_argument('--image', default='moat8-converter:stand17')
    parser.add_argument('--memory-mib', type=positive_mib, default=1536)
    parser.add_argument('--case', action='append')
    parser.add_argument('--clients', type=int, choices=(1, 2), default=1, help='simultaneous independent client containers')
    parser.add_argument('--as-mib', type=positive_mib, help='diagnostic AS override; never edits product code or the image')
    args = parser.parse_args()
    directory = args.directory.resolve()
    project = f'moat8-stand17-{os.getpid()}-{time.time_ns()}'
    volume = project + '-socket'
    name = project + '-server'
    observer = None
    observations = open(directory / 'memory-status.jsonl', 'w')
    try:
        docker('volume', 'create', volume)
        command = ()
        if args.as_mib is not None:
            # Keep every preamble operation; substitute only the measured AS ceiling.
            command = ('python', '-c', 'import resource; from moat8_converter import service; original=resource.setrlimit; resource.setrlimit=lambda limit,value: original(limit,(' + str(args.as_mib * 1024 * 1024) + ',)*2 if limit==resource.RLIMIT_AS else value); service.main()')
            print(json.dumps({'diagnostic_as_override_mib': args.as_mib}), flush=True)
        docker('run', '-d', '--name', name, *FLAGS, '--memory', f'{args.memory_mib}m', '-e', 'CONVERTER_CHILDREN=2', '-v', f'{volume}:/run/moat8-converter', args.image, *command)
        inspect(name, args.memory_mib)
        for _ in range(100):
            if subprocess.run(['docker', 'exec', name, 'python', '-m', 'moat8_converter.health'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0:
                break
            time.sleep(.05)
        else:raise TimeoutError('measurement server not healthy')
        observer = subprocess.Popen(['docker', 'exec', '-i', name, 'python', '-u', '-'], stdin=subprocess.PIPE, stdout=observations, text=True)
        observer.stdin.write(OBSERVER)
        observer.stdin.close()
        selected = [item for case in args.case or [] for item in ('--case', case)]
        outputs, clients = [], []
        try:
            for number in range(args.clients):
                results = open(directory / ('results.jsonl' if number == 0 else f'results-{number + 1}.jsonl'), 'w')
                outputs.append(results)
                clients.append(subprocess.Popen(['docker', 'run', '--rm', '--network', 'none', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--user', '10001:10001', '-v', f'{volume}:/run/moat8-converter:ro', '-v', f'{directory}:/corpus:ro', args.image, 'python', '-m', 'moat8_converter.corpus.client', '/corpus', *selected], stdout=results))
            codes = [client.wait() for client in clients]
            if any(codes):
                raise RuntimeError(f'measured client expectations failed: {codes}')
        finally:
            for results in outputs:
                results.close()
    finally:
        original_error = sys.exc_info()[0] is not None
        failures = []
        try:
            captured = subprocess.run(['docker', 'logs', name], text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
            (directory / 'converter.log').write_text(captured.stdout)
        except Exception as error:
            failures.append(f'log capture: {error}')
        try:
            if subprocess.run(['docker', 'rm', '-f', name], stdout=subprocess.DEVNULL).returncode:
                failures.append('server removal failed')
        except Exception as error:
            failures.append(f'server removal: {error}')
        if observer is not None:
            try:
                observer.wait(timeout=10)
            except Exception as error:
                failures.append(f'observer wait: {error}')
                try:
                    observer.kill()
                    observer.wait(timeout=10)
                except Exception as stop_error:
                    failures.append(f'observer stop: {stop_error}')
        try:
            observations.close()
        except Exception as error:
            failures.append(f'evidence close: {error}')
        try:
            if subprocess.run(['docker', 'volume', 'rm', volume], stdout=subprocess.DEVNULL).returncode:
                failures.append('volume removal failed')
        except Exception as error:
            failures.append(f'volume removal: {error}')
        for failure in failures:
            print(f'measurement cleanup: {failure}', file=sys.stderr)
        if failures and not original_error:
            raise RuntimeError('measurement resource cleanup failed')


if __name__ == '__main__':
    main()
