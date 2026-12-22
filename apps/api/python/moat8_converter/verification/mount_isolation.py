"""Incompatible with the current child_preamble: proc opens and mount-specific
errno assertions predate seccomp and Landlock. See README.md for historical
observations and the current outside-container corpus verification command.
"""
import ctypes
import errno
import json
import os
import socket

from moat8_converter.service import child_preamble


def probe():
    failures = []
    checked = []
    # Include every mounted directory, not just the previously writable shm.
    with open('/proc/self/mountinfo') as source:
        paths = {line.split()[4] for line in source}
    paths.update(('/tmp', '/run', '/home', '/dev/shm', '/dev/mqueue', '/dev/pts'))
    for directory in sorted(paths):
        if directory == '/run/moat8-converter' or not os.path.isdir(directory):
            continue
        path = directory.rstrip('/') + '/converter-mount-probe'
        try:
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        except OSError as error:
            checked.append([directory, errno.errorcode.get(error.errno, str(error.errno))])
            if error.errno not in (errno.EACCES, errno.EPERM, errno.EROFS, errno.ENOENT):
                failures.append('unexpected create error ' + path + ': ' + str(error.errno))
        else:
            os.close(fd)
            os.unlink(path)
            failures.append('created ' + path)
    # POSIX queues and PTYs create kernel-backed named state without regular
    # file payload writes; RLIMIT_FSIZE alone cannot close either route.
    libc = ctypes.CDLL(None, use_errno=True)
    queue = libc.mq_open(b'/converter-mount-probe', os.O_CREAT | os.O_EXCL | os.O_RDWR, 0o600, None)
    if queue != -1:
        libc.mq_close(queue)
        libc.mq_unlink(b'/converter-mount-probe')
        failures.append('created POSIX message queue')
    else:
        checked.append(['mq_open', errno.errorcode.get(ctypes.get_errno())])
        if ctypes.get_errno() != errno.ENOSPC:
            failures.append('queue limit not enforced: ' + str(ctypes.get_errno()))
    try:
        master = os.open('/dev/ptmx', os.O_RDWR | os.O_NOCTTY)
    except OSError as error:
        checked.append(['ptmx', errno.errorcode.get(error.errno)])
        if error.errno not in (errno.EACCES, errno.EPERM, errno.EROFS, errno.ENOENT):
            failures.append('unexpected PTY error: ' + str(error.errno))
    else:
        os.close(master)
        failures.append('created pseudo-terminal')
    # The Docker-managed resolver/identity files must also remain read-only.
    for path in ('/etc/hosts', '/etc/hostname', '/etc/resolv.conf'):
        try:
            fd = os.open(path, os.O_WRONLY)
        except OSError as error:
            checked.append([path, errno.errorcode.get(error.errno)])
            if error.errno not in (errno.EACCES, errno.EPERM, errno.EROFS):
                failures.append('unexpected write-open error ' + path + ': ' + str(error.errno))
        else:
            os.close(fd)
            failures.append('opened writable ' + path)
    return {'uid': os.getuid(), 'checked': checked, 'failures': failures}


if __name__ == '__main__':
    connection, peer = socket.socketpair()
    read_fd, write_fd = os.pipe()
    pid = os.fork()
    if pid == 0:
        try:
            child_preamble(connection, write_fd)
            result = probe()
            os.write(write_fd, json.dumps(result).encode())
            os._exit(0)
        except BaseException:
            os._exit(2)
    os.close(write_fd)
    connection.close()
    peer.close()
    with os.fdopen(read_fd, 'rb') as source:
        output = source.read()
    _, status = os.waitpid(pid, 0)
    assert status == 0, ('child failed', status)
    result = json.loads(output)
    print(json.dumps(result, sort_keys=True))
    assert result['uid'] == 10001, result
    assert not result['failures'], result['failures']
