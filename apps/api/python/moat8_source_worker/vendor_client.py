"""The shim: the vendor's HTTP client surface, implemented over the channel.

**Twelve members and no inheritance**.
The vendor type-hints ``self.http_client`` against a structural ``Protocol`` and never calls
``isinstance`` on it, so any object with the surface works:

    request  get  post  put  delete  patch  head  options  stream  aclose  is_closed  timeout

``timeout`` is a **property with a setter** and belongs to the list — it is the twelfth member and
the one an eleven-member reading of this design leaves out.

⚠ **The duck typing stops at the response.** Their ``raise_for_status``, their 401-refresh branch
and Linear's ``400``-disguised rate limit all read ``is_success``, ``status_code``, ``headers`` and
``json()`` off a genuine ``httpx.Response``, so this module *constructs one* rather than an object
of its own. The response type is part of the contract, and it is the whole reason ``httpx`` is a
dependency of a fork whose real client is somebody else's.

⚠ **Nothing here decides anything.** No retry, no backoff, no budget, no redirect policy, no address
check — every one of those is the Source Runtime's, on the other side of the pipe, which is the only
place they can see a vendored Source and a native one at once.

⚠ **It does, however, *remember***. Every answer it hands back is offered to a
``FailureLedger``, because the vendor's Sources isolate errors per entity type and an
``alwaysFull`` read that ends quietly over a prefix earns the deletion permit. Remembering is not
deciding: nothing here reacts to a status, and the Source's own handling runs exactly as it would
have. See ``failures.py``.

## What ``httpx.Request`` is doing in the middle of this

The vendor calls ``post(url, headers=…, json=…)`` and ``get(url, params=…)``: httpx's kwargs, with
httpx's encoding rules. Rather than reimplement query merging, JSON encoding, form encoding and
content-type defaulting — four chances to be subtly different from what the Source expects — a real
``httpx.Request`` is built and its ``url``, ``headers`` and ``content`` are what cross. The encoding
is then httpx's own, which is exactly the encoding the Source was written against.

## ⚠ Three headers do not cross, and one is rewritten

``host``, ``connection``, ``accept-encoding``, ``content-length`` and ``transfer-encoding`` are
httpx's framing of a connection this process does not have. On the way *back*, ``content-encoding``
and ``transfer-encoding`` are dropped and ``content-length`` is rewritten to the truth: our transport
returns a **decoded** body, and an ``httpx.Response`` built with ``content-encoding: gzip`` over
plain bytes raises ``DecodingError`` in its constructor. Measured, not assumed — it is what the first
version of this file did.
"""

from __future__ import annotations

from typing import Any, NoReturn

import httpx

from .failures import Answer, FailureLedger, outcome_for_answer
from .outcomes import NamedFailure
from .request_bridge import ChannelRequestFailed, RequestBridge, decode_body, encode_body

__all__ = ["ChannelHttpClient", "ChannelRequestRefused"]


class ChannelRequestRefused(ChannelRequestFailed, httpx.TransportError):
    """**A request that reached no provider, in a family their Sources already catch**.

    The Runtime could not perform it at all — a destination it refused, a body over the channel's
    ceiling, a read that was aborted — so there is no status to inspect and no response to hand
    back. The shim raises rather than inventing a ``502`` a Source would then retry against a
    provider that never heard from us.

    The same
    way a missing translation walks past their ``401`` branch. It keeps ``ChannelRequestFailed`` in
    its bases so that everything in this package that already names that type still catches it.

    ⚠ ``request_bridge``'s header worried that a recognisable type is a *swallowable* type, and it
    was right: their per-collection ``except Exception`` eats this as readily as anything else. That
    is answered by the ``FailureLedger`` rather than by refusing to be recognisable — a swallowed
    refusal is recorded at the boundary and reported when the read ends [``failures.py``].
    """

    def __init__(self, message: str, *, request: httpx.Request | None = None) -> None:
        # ⚠ httpx's own initialiser rather than `RuntimeError`'s, because `httpx.RequestError`
        # stores the request behind a property that *raises* when it was never set — and the first
        # thing a handler written against httpx does is read `error.request`.
        httpx.TransportError.__init__(self, message, request=request)

# httpx's framing of a socket this process does not own. The runtime's transport frames its own.
_REQUEST_HEADERS_NOT_OURS = frozenset({"host", "connection", "accept-encoding", "content-length", "transfer-encoding"})

# ⚠ The body that comes back is already decoded by the runtime's transport. Leaving these on would
# tell httpx to decode it a second time, which raises inside `httpx.Response.__init__`.
_RESPONSE_HEADERS_ALREADY_APPLIED = frozenset({"content-encoding", "transfer-encoding", "content-length"})

# The kwargs httpx's own request builder understands. Anything else a Source passes — `auth`,
# `follow_redirects`, `extensions` — is a decision this shim does not get to make and the runtime
# already made: redirects are refused rather than followed, and the credential is the Source's own
# `Authorization` header.
_BUILDER_KWARGS = ("params", "headers", "json", "content", "data", "files", "cookies")

_DEFAULT_TIMEOUT_S = 30.0


def _timeout_ms(timeout: Any) -> int | None:
    """Milliseconds from whatever a Source put in ``timeout=`` — a number, or an ``httpx.Timeout``.

    ⚠ Only a value that is *not there* becomes ``None``. A `0` is a Source asking for no wait at
    all, and an ``or None`` here would have turned that into the transport's own default — the
    widest possible reading of the narrowest possible request.

    ⚠ ``httpx.Timeout``'s four phases collapse to ``read``, because the runtime's transport has one
    number: a deadline over the whole call [``transport.ts``, ``HttpRequest.timeoutMs``]. ``read``
    is the one of the four that is about waiting for a provider rather than about a connection this
    process does not own, so it is the one that survives the collapse.
    """
    if isinstance(timeout, bool):
        return None
    if isinstance(timeout, (int, float)):
        return max(0, int(float(timeout) * 1000))
    read = getattr(timeout, "read", None)
    if isinstance(read, (int, float)):
        return max(0, int(float(read) * 1000))
    return None


class _Streamed:
    """What ``stream()`` returns: an async context manager, which is httpx's contract for it.

    ⚠ **The request crosses exactly as a verb's does, and has no framing of its own.** The answer is
    one whole body, because ``FetchHttpTransport`` reads one — under ``MAX_RESPONSE_BYTES``, enforced
    *while* reading, so the ceiling is real even though the frame is not chunked. A ``stream: true``
    flag and a run of chunk frames was the alternative and it was refused: the chunks would be
    chunks of a buffer the runtime had already assembled, so it buys a second framing to keep
    correct and a field nothing on the other side reads. When the transport grows a real streaming
    arm, the vocabulary grows chunk frames and ``PROTOCOL_VERSION`` moves with them.

    The response it yields is a genuine ``httpx.Response``, so ``aiter_bytes``, ``aiter_lines`` and
    ``aread`` all work on it — verified, because a response built from ``content=`` is not obviously
    iterable and a Source that streams would have found out at the worst moment.
    """

    def __init__(self, client: ChannelHttpClient, method: str, url: str, kwargs: dict[str, Any]) -> None:
        self._client = client
        self._method = method
        self._url = url
        self._kwargs = kwargs
        self._response: httpx.Response | None = None

    async def __aenter__(self) -> httpx.Response:
        self._response = await self._client._send(self._method, self._url, self._kwargs)
        return self._response

    async def __aexit__(self, *_exc: object) -> None:
        if self._response is not None:
            await self._response.aclose()


class ChannelHttpClient:
    """A vendored Source's HTTP client. Every call travels back to the Source Runtime."""

    def __init__(
        self,
        bridge: RequestBridge,
        *,
        failures: FailureLedger,
        timeout: Any = _DEFAULT_TIMEOUT_S,
        authority: Any = None,
    ) -> None:
        self._bridge = bridge
        self._timeout = timeout
        self._closed = False
        self._authority = authority
        # ⚠ **Every answer this client hands back is recorded here**.
        # Not so that the shim can react to one — it decides nothing — but because the vendor's own
        # per-collection `except Exception` can swallow whatever the Source raises about it, and an
        # `alwaysFull` read that ends normally over a prefix earns the deletion permit.
        # ⚠ Required, not defaulted: a client built with a ledger nobody reads records every failure
        # into nothing, which is silently the exact behaviour this module exists to prevent.
        self._failures = failures

    # ── the seven verbs, and the one they all go through ────────────────────────────────────────

    async def request(self, method: str, url: str, **kwargs: Any) -> httpx.Response:
        """Make an HTTP request."""
        return await self._send(method, url, kwargs)

    async def get(self, url: str, **kwargs: Any) -> httpx.Response:
        """Make a GET request."""
        return await self._send("GET", url, kwargs)

    async def post(self, url: str, **kwargs: Any) -> httpx.Response:
        """Make a POST request."""
        return await self._send("POST", url, kwargs)

    async def put(self, url: str, **kwargs: Any) -> httpx.Response:
        """Make a PUT request."""
        return await self._send("PUT", url, kwargs)

    async def delete(self, url: str, **kwargs: Any) -> httpx.Response:
        """Make a DELETE request."""
        return await self._send("DELETE", url, kwargs)

    async def patch(self, url: str, **kwargs: Any) -> httpx.Response:
        """Make a PATCH request."""
        return await self._send("PATCH", url, kwargs)

    async def head(self, url: str, **kwargs: Any) -> httpx.Response:
        """Make a HEAD request."""
        return await self._send("HEAD", url, kwargs)

    async def options(self, url: str, **kwargs: Any) -> httpx.Response:
        """Make an OPTIONS request."""
        return await self._send("OPTIONS", url, kwargs)

    # ── the other four ──────────────────────────────────────────────────────────────────────────

    def stream(self, method: str, url: str, **kwargs: Any) -> _Streamed:
        """Stream a request. Returns an async context manager, as httpx's own ``stream`` does."""
        return _Streamed(self, method, url, kwargs)

    async def aclose(self) -> None:
        """Close the client. There is no connection to close; what closes is this object's use."""
        self._closed = True

    @property
    def is_closed(self) -> bool:
        """Whether the client is closed."""
        return self._closed

    @property
    def timeout(self) -> Any:
        """The per-request timeout, as the Source last set it."""
        return self._timeout

    @timeout.setter
    def timeout(self, value: Any) -> None:
        # ⚠ Not decoration. A Source that widens its timeout for a slow endpoint has said something
        # about that endpoint, and the value goes out on every subsequent frame — bounded, on the
        # other side, by the transport's own maximum, which is the runtime's to keep.
        self._timeout = value

    # ── the crossing ────────────────────────────────────────────────────────────────────────────

    async def _send(self, method: str, url: str, kwargs: dict[str, Any]) -> httpx.Response:
        if self._closed:
            # httpx's own words, because a Source that handles this handles httpx's.
            raise RuntimeError("Cannot send a request, as the client has been closed.")

        request = httpx.Request(method.upper(), url, **{k: v for k, v in kwargs.items() if k in _BUILDER_KWARGS})
        body = request.read()
        headers = {name: value for name, value in request.headers.items() if name.lower() not in _REQUEST_HEADERS_NOT_OURS}
        marker = None
        if self._authority is not None:
            # Preserve the generation in cached provider headers. Replacing it unconditionally
            # with today's marker would silently authorize a stale request after rotation.
            marker = next((part for value in headers.values() for part in value.split()
                           if part.startswith("moat8-generation:")), None)
            if marker is None:
                marker = await self._authority.get_token()
            headers["x-moat8-worker-authority"] = marker
        timeout_ms = _timeout_ms(kwargs.get("timeout", self._timeout))

        frame: dict[str, Any] = {
            "method": request.method,
            "url": str(request.url),
            "headers": headers,
            **encode_body(body if body else None),
        }
        if timeout_ms is not None:
            frame["timeoutMs"] = timeout_ms

        where = f"{request.method} {request.url}"
        # ⚠ **The query string does not go into the ledger.** A ledger entry becomes the reason on a
        # `SourceReadOutcome`, which is logged and stored, and a provider that carries a token in a
        # query parameter would put it there — the same rule `AttributedRequest` states for a thrown
        # transport error [`transport.ts`]. The exception a *Source* sees keeps the whole URL,
        # because that never leaves this process.
        # ⚠ `copy_with` rather than reassembling the parts: `URL.netloc` is **bytes**, and decoding
        # it as ASCII raises inside `_send` on an internationalised host — a boundary that refused a
        # request would then die of its own log line. httpx does the IDNA itself.
        recorded = f"{request.method} {request.url.copy_with(query=None, fragment=None, userinfo=b'')}"

        def refuse(reason: str, cause: BaseException | None = None) -> NoReturn:
            """The one exit for a request that reached no provider: recorded, then raised."""
            self._failures.observed({"kind": "fatal", "reason": reason}, recorded)
            raise ChannelRequestRefused(f"{where}: {reason}", request=request) from cause

        try:
            answer = await self._bridge.perform(frame)
        except ChannelRequestFailed as error:
            refuse(str(error), error)

        failure = answer.get("failure")
        if failure is not None:
            refuse(str(failure))

        status = answer.get("status")
        if not isinstance(status, int):
            refuse("the runtime answered with no status")
        if status == 401 and marker is not None:
            self._authority._refused.set(marker)

        answered = answer.get("headers")
        content = decode_body(answer)
        response_headers = {
            name: value
            for name, value in (answered.items() if isinstance(answered, dict) else ())
            if name.lower() not in _RESPONSE_HEADERS_ALREADY_APPLIED
        }
        response_headers["content-length"] = str(len(content))

        # ⚠ Recorded **before** the response is handed over, and recorded whatever the Source then
        # does with it. Their `raise_for_status`, their own status branches and their per-collection
        # isolation all run after this line, and the ledger exists precisely because the last of
        # those can make the first two invisible [`failures.py`].
        # ⚠ The **request** goes with it, in the ledger's own terms: its content-call exemption asks
        # which call this was and whether it carried a paging parameter, and the parameter can be in
        # the query or in the JSON body. Assembled
        # here because this is the module that has `httpx`; `failures` deliberately does not. What is
        # *recorded* is still the query-less `recorded` above — the exemption reads the URL, the
        # reason never carries it.
        allocation = self._failures.allocation_failure(status, dict(answered) if isinstance(answered, dict) else {}, content)
        if not self._failures.is_empty_github_repository(status, content, request.method, request.url.raw_path.split(b"?", 1)[0].decode("ascii"), has_query=bool(request.url.query)):
            self._failures.observed(
                allocation or outcome_for_answer(status, dict(answered) if isinstance(answered, dict) else {}, content),
                recorded,
                Answer(status, request.method, request.url.path, list(request.url.params.multi_items()), body),
            )

        if allocation is not None:
            # Do not let the fork turn a reviewed allocation403 into generic forbidden.
            raise NamedFailure("throttled", allocation["reason"], retry_after_ms=allocation.get("retryAfterMs"))

        return httpx.Response(status_code=status, headers=response_headers, content=content, request=request)
