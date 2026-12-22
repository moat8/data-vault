"""The request path's Python end: a call goes out as a frame, an answer comes back.

**This is the load-bearing property of the whole design**. Inside the
worker the vendor's HTTP client is a shim; it forwards every call through here, and the Source
Runtime on the other side of the pipe performs it. Nothing else in the vendor's code performs I/O.
What that buys is not convenience — it is that the request budget, the address validation after DNS
resolution and after every redirect, and the streaming limits keep the only position in the call
stack where they can work. One ``socket.socket`` inside this process would dissolve all three, which
is why ``sandbox`` takes the call away rather than discouraging it.

**No new descriptor and no new mechanism.** A request is one more frame on fd 3 and its answer is
one more frame on fd 0 — the same two pipes the job arrived on, which is why ``channel.Inbound`` was
built as a thread feeding a queue rather than a single blocking read. When an answer
arrives the worker is *inside* a Source's ``await``, and a reader competing for the same event loop
would have had to be rewritten to interleave.

    worker  → runtime  {"kind":"request","id":0,"method":…,"url":…,"headers":{…},
                        "bodyBase64":…,"timeoutMs":…}
    runtime → worker   {"kind":"response","id":0,"status":…,"headers":{…},"bodyBase64":…}
                       {"kind":"response","id":0,"failure":"…"}

A token is asked for exactly the way a request is:

    worker  → runtime  {"kind":"token","id":1,"refresh":false}
    runtime → worker   {"kind":"token-answer","id":1,"token":"…"}
                       {"kind":"token-answer","id":1,"failure":"…"}

One id counter serves both, so an answer can never reach the wrong waiter whatever it is an answer
to. See ``token.ChannelTokenProvider`` for what the two ``refresh`` values mean to a Source.

⚠ **The body is base64 in both directions.** A provider's body is bytes; a JSON string is not. A
latin-1 error page, a lone surrogate, a gzip frame our own transport did not decode — every one of
them is a body that would survive "usually". A third more wire buys no decisions.

⚠ **A failure is not a status.** A refused destination, a body over the ceiling, a socket that never
opened: the runtime says so and this module raises, rather than inventing a ``502`` a Source would
then retry against a provider that never heard from us. What a *Source* sees is
``vendor_client.ChannelRequestRefused``, which is this exception in httpx's own family so that a
Source's ``except httpx.RequestError`` handling still works.

Everything here is the standard library. The shim that uses it — ``vendor_client`` — needs ``httpx``,
which arrives with the fork, and that is why the two are separate modules: this one runs in every
worker, and that one only when a Source asks for a client.
"""

from __future__ import annotations

import asyncio
import base64
import sys
from typing import Any, Literal

from .channel import Inbound, Outbound

__all__ = ["ChannelRequestFailed", "RequestBridge"]


class ChannelRequestFailed(RuntimeError):
    """The runtime could not perform a request at all, so there is no response to inspect.

    ⚠ **A Source never sees this class itself** — it sees ``vendor_client.ChannelRequestRefused``,
    which keeps this one in its bases and adds ``httpx.TransportError`` so that a Source's own
    ``except httpx.RequestError`` handling works against it. This module stays free of
    ``httpx`` because it runs in every worker and ``httpx`` arrives with the fork.

    ⚠ The worry that made this a bare ``RuntimeError`` was a real one — a recognisable exception is
    also a **swallowable** one, and the vendor's per-collection ``except Exception`` eats anything.
    That is answered by ``failures.FailureLedger``, which records a refused request at the boundary
    and reports it when the read ends, rather than by refusing to be recognisable at all.
    """


#: What the runtime may send in answer to something this worker asked. A frame of any other kind is
#: said out loud rather than dropped — see ``_route``.
_ANSWER_KINDS = frozenset({"response", "token-answer"})


class RequestBridge:
    """Sends question frames, and routes the answers back to whoever is waiting for them.

    One per read, owned by ``run``. It is the **only** reader of ``Inbound`` after the job frame:
    two readers of one queue is a design where an answer reaches the wrong caller.
    """

    def __init__(self, inbound: Inbound, outbound: Outbound) -> None:
        self._inbound = inbound
        self._outbound = outbound
        self._pending: dict[int, asyncio.Future[dict[str, Any]]] = {}
        self._next_id = 0
        self._task: asyncio.Task[None] | None = None
        self._stopped: BaseException | None = None

    def start(self) -> None:
        """Begin routing answers. Call once, after the job frame has been read."""
        self._task = asyncio.get_running_loop().create_task(self._route(), name="moat8-request-bridge")

    async def perform(self, request: dict[str, Any]) -> dict[str, Any]:
        """Send one HTTP request and wait for its answer. The shim's door."""
        return await self.exchange("request", request)

    async def exchange(self, kind: Literal["request", "token"], payload: dict[str, Any]) -> dict[str, Any]:
        """Send one question and wait for its answer.

        ``payload`` carries everything but the ``kind`` and the ``id``, both of which are this
        object's to assign — an id a caller could choose is an id two callers can collide on. The
        counter is shared across every kind of question, so a token's answer and a request's cannot
        be confused for one another however they interleave.
        """
        if self._stopped is not None:
            raise ChannelRequestFailed(f"the channel is no longer carrying requests: {self._stopped}")

        request_id = self._next_id
        self._next_id += 1
        future: asyncio.Future[dict[str, Any]] = asyncio.get_running_loop().create_future()
        self._pending[request_id] = future
        try:
            self._outbound.send({"kind": kind, "id": request_id, **payload})
        except BaseException:
            # ⚠ The frame never left, so nothing will ever answer it. Dropping the future here is
            # what keeps a failed `send` from becoming a Source that waits forever.
            self._pending.pop(request_id, None)
            raise
        try:
            return await future
        finally:
            self._pending.pop(request_id, None)

    async def close(self) -> None:
        """Stop routing and fail anything still waiting. Idempotent."""
        self._fail_pending(ChannelRequestFailed("the read ended while a request was still in flight"))
        task, self._task = self._task, None
        if task is None:
            return
        task.cancel()
        try:
            await task
        except (asyncio.CancelledError, Exception):  # noqa: BLE001 — closing must not raise
            pass

    # ── the answer loop ─────────────────────────────────────────────────────────────────────────

    async def _route(self) -> None:
        while True:
            try:
                frame = await self._inbound.next_frame()
            except asyncio.CancelledError:
                raise
            except BaseException as error:  # noqa: BLE001 — a broken channel is every caller's news
                self._fail_pending(ChannelRequestFailed(f"the channel failed while a request was in flight: {error}"))
                return

            if frame.get("kind") not in _ANSWER_KINDS:
                # ⚠ Said out loud rather than dropped. Nothing sends the worker anything else today,
                # so a frame here is either a newer runtime or a bug, and a silently ignored frame
                # is how the second of those becomes a read that hangs with no explanation.
                print(f"moat8-source-worker: ignoring an inbound {frame.get('kind')!r} frame", file=sys.stderr, flush=True)
                continue

            request_id = frame.get("id")
            future = self._pending.get(request_id) if isinstance(request_id, int) else None
            if future is None or future.done():
                print(
                    f"moat8-source-worker: an answer arrived for request {request_id!r}, which nobody is waiting for",
                    file=sys.stderr,
                    flush=True,
                )
                continue
            future.set_result(frame)

    def _fail_pending(self, error: BaseException) -> None:
        self._stopped = error
        for future in list(self._pending.values()):
            if not future.done():
                future.set_exception(error)
        self._pending.clear()


def encode_body(body: bytes | None) -> dict[str, Any]:
    """The body half of a request frame — absent rather than empty when there is none."""
    return {} if body is None else {"bodyBase64": base64.b64encode(body).decode("ascii")}


def decode_body(answer: dict[str, Any]) -> bytes:
    """The body of an answer. Absent is a zero-length body; malformed is a refusal.

    ⚠ ``validate=True``, and the type check above it, because the default ``b64decode`` *discards*
    every character outside the alphabet — so a corrupt body decodes to a short one and a Source
    sees a provider that answered nonsense. This is the same rule ``worker-protocol.ts``'s
    ``decodeBody`` enforces in the other direction; a rule kept at one end only is not a rule.
    """
    encoded = answer.get("bodyBase64")
    if encoded is None:
        return b""
    if not isinstance(encoded, str):
        raise ChannelRequestFailed(f"the runtime answered with a body that is {type(encoded).__name__}, not base64")
    try:
        return base64.b64decode(encoded, validate=True)
    except ValueError as error:
        raise ChannelRequestFailed(f"the runtime answered with a body that is not base64: {error}") from error
