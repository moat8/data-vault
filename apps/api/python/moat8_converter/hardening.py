"""Irreversible Linux restrictions, installed before a child reads any request.

Their only pathname opens after the preamble were lazy standard-library imports.
The deny filter leaves those traced reader operations alone after preloading,
and closes equivalent syscall entrypoints and the io_uring broker as well.
Numbers and layouts: Linux v6.12 syscall_64.tbl, asm-generic/unistd.h,
linux/{seccomp,filter,landlock}.h. No dependency or privileged Docker profile.
"""
import ctypes
import errno
import os
import platform


LIBC = ctypes.CDLL(None, use_errno=True)
LIBC.syscall.restype = ctypes.c_long

# These two native ABIs were actually traced. Unknown ABIs fail closed.
# Names retain the provenance of the kernel numbers, rather than an opaque set.
DENIED = {
    'x86_64': dict(open=2, socket=41, socketpair=53, clone=56, fork=57,
                   vfork=58, execve=59, creat=85, ptrace=101, mq_open=240,
                   openat=257, perf_event_open=298, open_by_handle_at=304,
                   execveat=322),
    'aarch64': dict(openat=56, ptrace=117, mq_open=180, socket=198,
                   socketpair=199, clone=220, perf_event_open=241,
                   open_by_handle_at=265, execveat=281, execve=221),
}
COMMON_DENIED = dict(io_uring_setup=425, io_uring_enter=426,
                     io_uring_register=427, open_tree=428, fsopen=430,
                     pidfd_open=434, clone3=435, openat2=437)
AUDIT_ARCH = {'x86_64': 0xc000003e, 'aarch64': 0xc00000b7}


class Filter(ctypes.Structure):
    _fields_ = [('code', ctypes.c_ushort), ('jt', ctypes.c_ubyte),
               ('jf', ctypes.c_ubyte), ('k', ctypes.c_uint32)]


class Program(ctypes.Structure):
    _fields_ = [('length', ctypes.c_ushort), ('filter', ctypes.POINTER(Filter))]


def restrict_child():
    architecture = platform.machine()
    if architecture not in AUDIT_ARCH:
        raise RuntimeError('unsupported sandbox architecture')
    # No granted rules: every filesystem right of our measured ABI is denied.
    # ABI 5 introduced the last filesystem bit (IOCTL_DEV). Linux 6.17's ABI 7
    # adds logging controls only: its UAPI still has filesystem bits 0..15.
    # See v6.17/include/uapi/linux/landlock.h and landlock.rst.
    # Reject older/unknown future ABIs instead of silently installing a partial
    # filesystem sandbox; the measured local and production kernels both use 6.
    abi = LIBC.syscall(444, None, 0, 1)  # LANDLOCK_CREATE_RULESET_VERSION
    if not 5 <= abi <= 7:
        raise OSError(ctypes.get_errno() or errno.ENOTSUP, 'Landlock ABI')
    handled_fs = ctypes.c_uint64((1 << 16) - 1)
    descriptor = LIBC.syscall(444, ctypes.byref(handled_fs), ctypes.sizeof(handled_fs), 0)
    if descriptor < 0:
        raise OSError(ctypes.get_errno(), 'landlock_create_ruleset')
    try:
        if LIBC.prctl(38, 1, 0, 0, 0) != 0:  # PR_SET_NO_NEW_PRIVS
            raise OSError(ctypes.get_errno(), 'PR_SET_NO_NEW_PRIVS')
        if LIBC.syscall(446, descriptor, 0) != 0:
            raise OSError(ctypes.get_errno(), 'landlock_restrict_self')
    finally:
        os.close(descriptor)

    # BPF load arch (seccomp_data offset 4), verify it, then load nr (offset 0).
    # Foreign audit architectures die; x32 uses the x86_64 audit arch but a
    # separate syscall-number bit, which is denied before native-number checks.
    instructions = [(0x20, 0, 0, 4), (0x15, 1, 0, AUDIT_ARCH[architecture]),
                    (0x06, 0, 0, 0x80000000), (0x20, 0, 0, 0)]
    if architecture == 'x86_64':
        instructions.extend([(0x45, 0, 1, 0x40000000),
                             (0x06, 0, 0, 0x00050000 | errno.EPERM),
                             # Also deny the legacy x32-only number range.
                             (0x35, 0, 2, 512), (0x35, 1, 0, 548),
                             (0x06, 0, 0, 0x00050000 | errno.EPERM)])
    for number in (*DENIED[architecture].values(), *COMMON_DENIED.values()):
        instructions.extend([(0x15, 0, 1, number),
                             (0x06, 0, 0, 0x00050000 | errno.EPERM)])
    instructions.append((0x06, 0, 0, 0x7fff0000))  # SECCOMP_RET_ALLOW
    filters = (Filter * len(instructions))(*(Filter(*item) for item in instructions))
    program = Program(len(filters), filters)
    if LIBC.prctl(22, 2, ctypes.byref(program), 0, 0) != 0:
        raise OSError(ctypes.get_errno(), 'PR_SET_SECCOMP')
