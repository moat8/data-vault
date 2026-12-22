"""Ephemeral self-restriction only; stdlib, no environment or application access.

Run through stdin with python -B. Linux x86_64/aarch64 syscall ABI is required.
"""
import ctypes
import json
import os
import platform


def main():
    machine = platform.machine()
    assert machine in ('x86_64', 'aarch64'), machine
    with open('/proc/self/status') as status:
        capabilities = next(line.split()[1] for line in status if line.startswith('CapEff:'))
    assert int(capabilities, 16) == 0, 'probe must have no effective capabilities'
    libc = ctypes.CDLL(None, use_errno=True)
    def call(number, *arguments):
        result = libc.syscall(number, *arguments)
        if result == -1:
            raise OSError(ctypes.get_errno(), 'Landlock syscall failed')
        return result
    abi = call(444, ctypes.c_void_p(), 0, 1)
    class Ruleset(ctypes.Structure):
        _fields_ = [('handled_access_fs', ctypes.c_uint64)]
    class PathBeneath(ctypes.Structure):
        _pack_ = 1
        _fields_ = [('allowed_access', ctypes.c_uint64), ('parent_fd', ctypes.c_int32)]
    ruleset = Ruleset(12)  # READ_FILE | READ_DIR, available since ABI 1.
    fd = call(444, ctypes.byref(ruleset), ctypes.sizeof(ruleset), 0)
    path = os.open('/usr', os.O_PATH | os.O_CLOEXEC)
    try:
        rule = PathBeneath(12, path)
        added = call(445, fd, 1, ctypes.byref(rule), 0)
        if libc.prctl(38, 1, 0, 0, 0) != 0:
            raise OSError(ctypes.get_errno(), 'no_new_privs failed')
        restricted = call(446, fd, 0)
    finally:
        os.close(path)
        os.close(fd)
    print(json.dumps(dict(uid=os.getuid(), effective_capabilities=capabilities, machine=machine, abi=abi, add_rule=added, restrict_self=restricted)))


if __name__ == '__main__':
    main()
