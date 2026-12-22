"""The wire: newline-delimited JSON over two inherited pipes, and never a socket.

**Pipes, because the worker must have no network capability at all**. A localhost
HTTP or WebSocket channel would have been the ordinary choice and it is refused here: it would hand
the worker a socket, which is precisely the thing ``sandbox`` exists to take away, and the whole
boundary rests on the worker being unable to reach anything we did not hand it. A pipe is given to
the process at ``fork`` time and cannot be dialled by anyone else.

**Which pipes, and why not stdout.** Frames in arrive on **fd 0**; frames out leave on **fd 3**, an
extra descriptor the parent creates alongside the standard three.

- Standard output and standard error stay the worker's own voice. The vendor's tree is fifty-eight
  thousand lines we did not write, its logger is handed to a Source as-is [spec — "logger →
  theirs"], and one ``print()`` anywhere in it would corrupt a protocol multiplexed onto fd 1. On
  fd 3 the same ``print()`` is a log line and nothing more.
- Frames in on fd 0 rather than a second extra descriptor, because the direction already has a
  descriptor and closing it has a meaning worth having: **EOF on fd 0 means the parent is gone**,
  and a worker whose runtime died has no read left to perform. See ``Inbound``.

**One JSON object per line, UTF-8.** JSON escapes every newline inside a string, so a line break in
the payload cannot be a frame break — the framing needs no length prefix and stays readable in a
log. ``allow_nan=False`` is deliberate: ``NaN`` and ``Infinity`` are not JSON, and a silent
``NaN`` crossing to a parser that rejects it would surface as a truncated read rather than as the
bad value it is.

The frames, and the whole vocabulary:

    runtime → worker   {"kind":"job","source":…,"config":…,"cursor":…}
    worker  → runtime  {"kind":"started","pid":…,"protocol":2,"sources":[…]}
                       {"kind":"entity","entity": <the whole dump, unaltered>}
                       {"kind":"done","cursor": <read out after the generator is exhausted>}
                       {"kind":"failed","outcome":{"kind":…,"reason":…}}

⚠ ``entity`` carries the **whole entity dump**, not a projection of it. It is a
superset, it costs nothing, and it is what stops the undecided question of how a vendored entity
becomes files from being able to force a change to this wire later.

A request out, a response back in. a token question out, a
token or a refusal back in. and takes the ``token`` field **off** the job. what a worker holds it
asked for, which is what lets ``force_refresh()`` be a question the Source Runtime answers.
"""

from __future__ import annotations

import asyncio
import json
import os
import threading
from typing import Any, Callable

__all__ = ["FRAME_IN_FD", "FRAME_OUT_FD", "Outbound", "Inbound", "FrameTooLarge"]

FRAME_IN_FD = 0
FRAME_OUT_FD = 3

# A frame this large is a runaway, not a corpus. The runtime enforces the same ceiling from its
# side; stated in both places because whichever end breaks first is the end somebody debugs.
MAX_FRAME_BYTES = 64 * 1024 * 1024

_READ_CHUNK = 64 * 1024

# Kept here as well as in `__main__` so the belt below cannot be wrong about it. The runtime reads
# this code as "the parent went away", never as a Source's own failure.
_EXIT_PARENT_GONE = 70


class FrameTooLarge(RuntimeError):
    """A single line exceeded ``MAX_FRAME_BYTES`` before its newline arrived."""


class Outbound:
    """Frames worker → runtime."""

    def __init__(self, fd: int = FRAME_OUT_FD) -> None:
        os.set_blocking(fd, True)
        self._file = os.fdopen(fd, "wb")
        self._lock = threading.Lock()

    def send(self, frame: dict[str, Any]) -> None:
        line = json.dumps(frame, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")
        if len(line) > MAX_FRAME_BYTES:
            raise FrameTooLarge(f"a {frame.get('kind')!r} frame was {len(line)} bytes, over the {MAX_FRAME_BYTES} ceiling")
        with self._lock:
            self._file.write(line)
            self._file.write(b"\n")
            self._file.flush()

    def close(self) -> None:
        with self._lock:
            try:
                self._file.close()
            except OSError:
                pass


class Inbound:
    """Frames runtime → worker, read on a daemon thread and delivered to the event loop.

    A thread rather than ``loop.connect_read_pipe`` for one reason that matters later:
    the worker is *inside* a Source's ``await`` when a response arrives, and a reader that is a
    plain coroutine competing for the same loop is a design that has to be rewritten to interleave.
    A thread and a queue interleave already.

    ⚠ **EOF is not the end of a stream, it is the death of the parent.** Nothing closes fd 0 in
    normal operation. the runtime holds it open for the life of the read and kills the process
    rather than closing it.

    ⚠ It exits immediately, and *tries* to say so on standard error — in that order, never the
    reverse. A runtime that died took its end of every pipe with it, so the log line writes to a
    broken pipe and raises; the first version logged first, which killed this daemon thread and left
    a real worker alive indefinitely holding an access token. Nothing between EOF and the exit may
    be able to prevent the exit.
    """

    def __init__(self, loop: asyncio.AbstractEventLoop, fd: int = FRAME_IN_FD) -> None:
        os.set_blocking(fd, True)
        self._loop = loop
        self._fd = fd
        self._queue: asyncio.Queue[dict[str, Any] | BaseException] = asyncio.Queue()
        self._finished = threading.Event()
        self._on_parent_gone: Callable[[], None] = lambda: None

    def finished(self) -> None:
        """Say the read is over, so a closing fd 0 is a shutdown rather than an abandonment."""
        self._finished.set()

    def start(self, on_parent_gone: Callable[[], None]) -> None:
        self._on_parent_gone = on_parent_gone
        threading.Thread(target=self._pump, name="moat8-inbound", daemon=True).start()

    async def next_frame(self) -> dict[str, Any]:
        item = await self._queue.get()
        if isinstance(item, BaseException):
            raise item
        return item

    def _deliver(self, item: dict[str, Any] | BaseException) -> None:
        self._loop.call_soon_threadsafe(self._queue.put_nowait, item)

    def _pump(self) -> None:
        buffer = bytearray()
        while True:
            try:
                chunk = os.read(self._fd, _READ_CHUNK)
            except OSError as error:
                self._deliver(error)
                return
            if not chunk:
                if not self._finished.is_set():
                    # ⚠ Belt to `parent_gone`'s braces. This thread is a daemon, so an exception
                    # raised in here is printed and swallowed and the worker simply keeps running —
                    # which is how an orphan survives. Nothing between EOF and the exit is allowed
                    # to be the reason the exit did not happen.
                    try:
                        self._on_parent_gone()
                    finally:
                        os._exit(_EXIT_PARENT_GONE)
                return
            buffer.extend(chunk)
            if len(buffer) > MAX_FRAME_BYTES:
                self._deliver(FrameTooLarge(f"an inbound frame passed {MAX_FRAME_BYTES} bytes with no newline"))
                return
            while True:
                newline = buffer.find(b"\n")
                if newline < 0:
                    break
                line = bytes(buffer[:newline])
                del buffer[: newline + 1]
                if not line.strip():
                    continue
                try:
                    frame = json.loads(line.decode("utf-8"))
                except (UnicodeDecodeError, ValueError) as error:
                    self._deliver(error)
                    return
                if not isinstance(frame, dict):
                    self._deliver(ValueError(f"an inbound frame was {type(frame).__name__}, not an object"))
                    return
                self._deliver(frame)
