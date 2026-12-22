"""The bootstrap. ⚠ The order of the first three statements is the security property.

    1. build the event loop      — asyncio's self-pipe is a socketpair, so this must precede (2)
    2. seal the process          — before any job code is imported, let alone run
    3. import the Sources        — which is the first line of code that is not ours

Get (1) and (2) the wrong way round and the worker cannot start a loop at all; get (2) and (3) the
wrong way round and a vendored module gets to run at import time with the network still open. Both
mistakes are quiet, which is why they are written down here and asserted by
``apps/api/test/vendored-worker-channel.test.ts`` from outside.

``loop.run_until_complete`` rather than ``asyncio.run`` for the same reason: ``asyncio.run`` builds
a *second* loop, and by then ``socket.socketpair`` is gone.

Run as ``python3 -B -u -m moat8_source_worker`` with this package's parent on ``PYTHONPATH``.
``-B`` is not a preference: without it the first import writes ``__pycache__`` beside the source,
and *the worker writes nothing to disk*  would be false before the job even
starts.
"""

from __future__ import annotations

import asyncio
import os
import resource
import signal
import sys

from . import PROTOCOL_VERSION
from .channel import Inbound, Outbound
from .outcomes import NamedFailure
from .registry import JobRequest
from .run import run_one_job, started_frame
from .sandbox import seal

# ⚠ The runtime distinguishes these from a Source's own failure, which never sets an exit code at
# all: a job that failed sends a `failed` frame and exits 0.
EXIT_PARENT_GONE = 70
EXIT_CHANNEL_BROKEN = 71

# ponytail: a starting number, not a measured one. The live pass reads
# the peak-memory line below off a real vendored Source read and sets the real cap here. ⚠ It caps
# *address space*, not resident memory: reserved-but-untouched mappings (thread stacks, malloc
# arenas) count against it, so a cap hit reads as a `MemoryError` in a read that may not have been
# using much. Compare the peak RSS line with the cap before lowering it.
ADDRESS_SPACE_CAP_BYTES = 2 * 1024**3

# **An experimental Source's worker, capped harder**.
# Two of them at most (the `refresh-experimental` lane) inside a 3 GiB container, so 1 GiB each keeps
# an out-of-memory kill from reaching the Node worker. The CPU ceiling ends a Source that spins; the
# nice keeps it behind every verified read while it runs.
EXPERIMENTAL_ADDRESS_SPACE_CAP_BYTES = 1 * 1024**3
EXPERIMENTAL_CPU_CAP_SECONDS = 30 * 60
# The soft CPU limit is a SIGXCPU the worker turns into a failed read and its peak-memory line; the hard one, this much later, is the SIGKILL for a Source stuck where no handler runs.
EXPERIMENTAL_CPU_GRACE_SECONDS = 60
EXPERIMENTAL_NICE = 10

#: The line the runtime reads back as the Source's peak memory, with the byte count in the braces.
#: ``worker-channel.ts`` matches the same line as ``PEAK_MEMORY_LINE``; the two must agree.
PEAK_MEMORY_LINE = "moat8-source-worker: peak memory {} bytes"


def cap_memory() -> None:
    """Cap this process's address space, so one runaway read cannot take the host's memory with it.

    ⚠ Linux only — the image, CI and a Linux laptop. macOS does not enforce ``RLIMIT_AS``
    (``setrlimit`` there either refuses or is ignored), so it is skipped rather than pretended. The hard
    limit is lowered too, so nothing the vendor imports afterwards can raise the soft one back; an
    existing lower hard limit (a container's ``ulimit``) is kept rather than refused.
    """
    if not sys.platform.startswith("linux"):
        return
    _, hard = resource.getrlimit(resource.RLIMIT_AS)
    cap = ADDRESS_SPACE_CAP_BYTES if hard == resource.RLIM_INFINITY else min(ADDRESS_SPACE_CAP_BYTES, hard)
    resource.setrlimit(resource.RLIMIT_AS, (cap, cap))


def cap_experimental(job: JobRequest) -> None:
    """Lower this process's caps for an experimental Source, once its job has said it is one.

    After the job frame rather than at boot, because the job is where the worker learns it
     — and still before the Source is resolved, so none of its code runs uncapped. Lowering
    a limit needs no privilege, and the hard limit goes down with the soft one, as ``cap_memory``'s.

    ⚠ Linux only, like ``cap_memory``. ``RLIMIT_CPU`` has a soft limit below the hard one: the soft
    one is a ``SIGXCPU``, which ``out_of_cpu`` turns into a ``fatal`` read that still ends through
    ``main``'s ``finally`` and says its peak memory. The hard one is a ``SIGKILL`` — the backstop for
    a Source stuck in C code, where no Python handler runs; the runtime reads that as a worker killed
    from outside, which fails the read too [``worker-channel.ts``].
    """
    if not job.experimental or not sys.platform.startswith("linux"):
        return
    for limit, soft_cap, hard_cap in (
        (resource.RLIMIT_AS, EXPERIMENTAL_ADDRESS_SPACE_CAP_BYTES, EXPERIMENTAL_ADDRESS_SPACE_CAP_BYTES),
        (resource.RLIMIT_CPU, EXPERIMENTAL_CPU_CAP_SECONDS, EXPERIMENTAL_CPU_CAP_SECONDS + EXPERIMENTAL_CPU_GRACE_SECONDS),
    ):
        _, hard = resource.getrlimit(limit)
        hard = hard_cap if hard == resource.RLIM_INFINITY else min(hard_cap, hard)
        resource.setrlimit(limit, (min(soft_cap, hard), hard))
    signal.signal(signal.SIGXCPU, out_of_cpu)
    os.nice(EXPERIMENTAL_NICE)


def out_of_cpu(_signum: int, _frame: object) -> None:
    """End the read at the soft CPU limit, as any fatal failure ends it.

    Raised wherever the main thread is — inside the spinning Source, as a rule, where ``run_one_job``
    sends it as the ``failed`` frame. The kernel repeats ``SIGXCPU`` every second past the soft limit,
    so the handler stands down first: the second one must not interrupt the ending of the first.
    """
    signal.signal(signal.SIGXCPU, signal.SIG_IGN)
    raise NamedFailure("fatal", f"the experimental read used its {EXPERIMENTAL_CPU_CAP_SECONDS} seconds of CPU")


def say_peak_memory() -> None:
    """Say, once, on standard error, the most memory this process held — ``ru_maxrss``, in bytes.

    Written as the process ends rather than on a frame: it is a measurement for the operator, not
    part of the protocol, and the runtime logs it from the worker's own voice [``worker-channel.ts``].
    A worker that leaves by ``os._exit`` (the runtime gone, no channel) or is killed says nothing.
    """
    peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    # ⚠ Kibibytes on Linux, bytes on macOS — the one unit this line promises is bytes.
    peak_bytes = peak if sys.platform == "darwin" else peak * 1024
    try:
        print(PEAK_MEMORY_LINE.format(peak_bytes), file=sys.stderr, flush=True)
    except OSError:
        # The runtime is gone and took standard error with it; there is nobody left to tell.
        pass


def main() -> int:
    loop = asyncio.new_event_loop()
    # Named as *the* loop as well as held as a local: `asyncio.Queue` and anything else that reaches
    # for the current loop must find this one, and there will never be a second.
    asyncio.set_event_loop(loop)
    seal()
    # Between the seal and the vendor, so the cap is in place before a line of theirs runs.
    cap_memory()

    # Only now, with the loop built and the network gone, does anything outside this package's own
    # bootstrap get to run.
    from . import sources as _sources  # noqa: F401  (importing is what registers them)

    try:
        outbound = Outbound()
    except OSError as error:
        print(f"moat8-source-worker: no frame channel on fd 3 ({error})", file=sys.stderr, flush=True)
        return EXIT_CHANNEL_BROKEN

    inbound = Inbound(loop)

    def parent_gone() -> None:
        # ⚠⚠ The exit must not depend on the log line landing. When the runtime dies its ends of
        # *all* the pipes close, so this `print` writes to a broken pipe and raises — and the first
        # version put it first, which meant the exception killed the reader thread and the worker
        # lived on as an orphan holding an access token. Measured: an orphan survived indefinitely.
        # Say what happened if we still can, but leave regardless.
        try:
            print("moat8-source-worker: the runtime closed the channel; abandoning the read", file=sys.stderr, flush=True)
        except BaseException:  # noqa: BLE001 — a broken pipe here is the normal case, not an error
            pass
        os._exit(EXIT_PARENT_GONE)

    inbound.start(parent_gone)

    try:
        outbound.send(started_frame(os.getpid(), PROTOCOL_VERSION))
        loop.run_until_complete(run_one_job(inbound, outbound, before_run=cap_experimental))
    finally:
        outbound.close()
        say_peak_memory()
        # An async generator abandoned mid-iteration is finalized by the garbage collector, which
        # prints `async generator ignored GeneratorExit` to standard error — straight into the
        # diagnostics a person reads to understand a failure. Closing them here keeps the failure
        # message about the failure.
        loop.run_until_complete(loop.shutdown_asyncgens())
        loop.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
