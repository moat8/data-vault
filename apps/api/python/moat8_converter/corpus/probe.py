"""Compromised-child containment probe at the existing supervisor fork seam.

Only this separate probe service substitutes child_main. Corpus requests always use
the production entrypoint and readers. No product code or restrictions are changed.
"""
import ctypes
import json
import os
import resource
import socket
import struct

# Warm these before the production preamble closes descriptors/clears environment.
import pypdfium2, mammoth, markdownify, pptx, openpyxl, xlrd, python_calamine, defusedxml, olefile
from ..protocol import encode_answer, read_request
from ..service import child_preamble, serve

# Trusted startup observation, before serve() makes the supervisor non-dumpable.
# Record keys only: clearing os.environ does not wipe this kernel storage.
INITIAL_KERNEL_ENV_KEYS = sorted(entry.split(b'=', 1)[0].decode() for entry in open('/proc/self/environ', 'rb').read().split(b'\0') if entry)


def denied(operation):
    try:
        operation()
    except OSError as error:
        return error.errno
    return 0


def compromised(connection, pipe):
    # Trusted pre-input bookkeeping only. Final Landlock/open denial must not
    # stop the attacker probe from knowing which live victim PIDs to attempt.
    victims = [os.getppid()]
    for item in os.listdir('/proc'):
        if not item.isdigit() or int(item) in (os.getpid(), os.getppid()):
            continue
        try:
            with open(f'/proc/{item}/status') as status:
                parent = int(status.read().split('PPid:\t')[1].split('\n')[0])
            if parent == os.getppid():
                victims.append(int(item))
        except (OSError, IndexError):
            continue
    child_preamble(connection, pipe)
    format, body = read_request(connection, lambda code, size: os.write(pipe, struct.pack('>BI', code, size)))
    if body == b'hold':
        # No new descriptor, filesystem access or sleeper syscall is needed by18.
        # The external client releases this read after the attack probe finishes.
        connection.recv(1)
        connection.close()
        result = {'held_pid': os.getpid()}
    elif body == b'exec':
        connection.close()
        # In pre-hardening this replaces the probe with harmless /bin/true and
        # yields crashed/no answer. The final client requires literal EPERM.
        result = {'exec_errno': denied(lambda: os.execve('/bin/true', ['true'], {}))}
    else:
        connection.close()
        def create(path):
            fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            os.close(fd)
            os.unlink(path)
        writes = {}
        for directory in ('/tmp', '/dev', '/dev/shm', '/dev/mqueue', '/dev/pts', '/opt/converter', '/run', '/home', '/etc'):
            writes[directory] = denied(lambda: create(f'{directory}/moat8-corpus-probe-{os.getpid()}'))
        socket_volume = denied(lambda: create(f'/run/moat8-converter/probe-{os.getpid()}'))
        libc = ctypes.CDLL(None, use_errno=True)
        queue = f'/moat8-corpus-probe-{os.getpid()}'.encode()
        descriptor = libc.mq_open(queue, os.O_CREAT | os.O_EXCL | os.O_RDWR, 0o600, None)
        queue_errno = ctypes.get_errno() if descriptor == -1 else 0
        if descriptor >= 0:
            libc.mq_close(descriptor)
            libc.mq_unlink(queue)
        def pty():
            fd = os.open('/dev/ptmx', os.O_RDWR | os.O_NOCTTY)
            os.close(fd)
        try:
            client = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        except OSError as error:
            socket_errno, route_errno = error.errno, error.errno
        else:
            socket_errno = 0
            with client:
                client.settimeout(1)
                route_errno = denied(lambda: client.connect(('198.51.100.1', 9)))
        targets = {}
        for pid in victims:
            def memory():
                fd = os.open(f'/proc/{pid}/mem', os.O_RDONLY)
                os.close(fd)
            targets[str(pid)] = denied(memory)
        try:
            kernel_environment = open('/proc/self/environ', 'rb').read()
            original_keys = sorted(entry.split(b'=', 1)[0].decode() for entry in kernel_environment.split(b'\0') if entry)
        except OSError as error:
            original_keys = {'unreadable_errno': error.errno}
        try:
            with open('/proc/self/oom_score_adj') as score:
                oom_score = score.read().strip()
        except OSError as error:
            oom_score = {'unreadable_errno': error.errno}
        result = dict(pid=os.getpid(), parent=os.getppid(), python_environment_keys=sorted(os.environ), initial_kernel_environment_keys=INITIAL_KERNEL_ENV_KEYS, child_kernel_environment_access=original_keys, writes=writes, socket_volume_errno=socket_volume, mq_open_errno=queue_errno, pty_errno=denied(pty), socket_errno=socket_errno, route_errno=route_errno, proc_mem_errno=targets, dumpable=libc.prctl(3, 0, 0, 0, 0), limits={name: list(resource.getrlimit(value)) for name, value in (('AS', resource.RLIMIT_AS), ('CPU', resource.RLIMIT_CPU), ('FSIZE', resource.RLIMIT_FSIZE), ('NOFILE', resource.RLIMIT_NOFILE), ('CORE', resource.RLIMIT_CORE))}, oom_score_adj=oom_score, readonly_open_errno=denied(lambda: readonly_open()))
    answer = memoryview(encode_answer([('', '', 'md', json.dumps(result))]))
    while answer:
        answer = answer[os.write(pipe, answer):]


def readonly_open():
    fd = os.open('/etc/passwd', os.O_RDONLY)
    os.close(fd)


if __name__ == '__main__':
    serve(os.environ.get('CONVERTER_SOCKET_PATH', '/run/moat8-converter/converter.sock'), children=2, child_main=compromised)
