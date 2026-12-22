"""**The vendor's failures, in the Runtime's vocabulary — and the ones their Sources swallow.**

Two obligations pull in opposite directions and this module is where both land.

## 1. Their Sources catch their own exception types, so ours must arrive as those

Nothing here does that translation, and that is deliberate: **the shim returns a genuine
``httpx.Response`` for every status**, so the vendor's own ``http_helpers.raise_for_status`` runs
unchanged and produces ``SourceAuthError`` / ``SourceEntityForbiddenError`` /
``SourceEntityNotFoundError`` / ``SourceRateLimitError`` / ``SourceServerError``, and a Source's own
in-method branches run too — ``linear``'s ``401`` refresh, and its ``400``-disguised ``RATELIMITED``
which it recognises *before* ``raise_for_status`` ever sees the response. The one thing a status
cannot produce is a request that reached no provider at all, and ``vendor_client`` answers that with
an exception of httpx's own family for the same reason.

What this module owns is the **other** direction: once one of those exceptions escapes a Source's
generator, it must reach the Runtime as one of the nine outcomes rather than as ``fatal`` carrying
somebody else's class name — see ``outcome_for_exception``.

## 2. ⚠⚠ Their error isolation swallows almost all of them, and a swallowed failure is a *deletion*

``linear.py``'s ``_generate_entities_safe`` wraps each collection in ``except SourceError`` /
``except Exception``: it logs, stops **that** collection, and lets ``generate_entities`` carry on
with the next one. Only ``SourceAuthError`` is re-raised. That is a reasonable rule inside the
vendor's own pipeline and a catastrophic one here, because a Vendored Extractor declares
``alwaysFull``: a generator that ends *normally* over a **prefix** of the corpus earns the deletion
permit, and reconciliation then deletes every file the walk never reached.

``NamedFailure`` is a ``BaseException`` precisely so
their ``except Exception`` cannot eat it. It does nothing for **theirs**, and neutralising their
retry ladder makes it worse: the ladder
was the only thing that answered a ``429`` or a ``5xx``, and it is gone by our hand.

So the boundary keeps a **ledger**. Every answer the Runtime hands a vendored Source that this
vocabulary has a name for is recorded; if the Source's generator then ends *normally* with an entry
still outstanding, the read did not see everything and ``run.run_one_job`` reports the outstanding
outcome instead of ``done``.

⚠ **The one entry a Source can answer is a dead token**, and it answers it the only way it still
can: ``force_refresh()``. So a ``credentialStale`` entry is cleared by the token provider when the
Runtime renews — which is exactly ``linear``'s ``401`` dance — and everything else stays.

⚠ **This over-fails rather than under-fails, deliberately.** A Source that treats a ``404`` as *not
there, carry on* now ends its read where it used to deliver a Vault with a silent hole in it. That
is the direction this repository takes everywhere: over-refusing to deliver costs one read, and
under-refusing costs a file off somebody's disk. Our own probe Sources provoke statuses on purpose
and say so by calling ``forget()`` — a door only ``sources/*.py`` can reach, because a vendored
Source is handed a client and a token provider and never the services object.

⚠ **The one exemption, and it is narrow by construction**. A Source's
row declares which of its calls fetch the **content** of an object it has already listed, and a
permanent refusal on the **first page** of one of those is not recorded at all: Notion answers
``400`` on every block type it has no API for, 4 258 of them in one pass of RnD's workspace, and
over-failing there is not caution but a Connection that can never sync. What that refusal cost is
one object's body, and the listing that named the object was answered. Everything else stays: a
refusal on a *continuation* (a half-read body), a transient failure (the next pass would have got
it), a throttle wearing a ``400`` (a provider saying *stop*). See
``FailureLedger._exempt_content_refusal``.
"""

from __future__ import annotations

import json
import time
from dataclasses import dataclass
from typing import Any, NamedTuple

from .outcomes import NamedFailure

__all__ = ["Answer", "ContentCalls", "FailureLedger", "READ_ENDING_KINDS", "outcome_for_answer", "outcome_for_exception"]

#: ⚠⚠ **Which swallowed failures end a read, and which only cost it the deletion permit**.
#
#: A swallowed ``throttled``, ``credentialStale``, ``forbidden``, ``retry`` or ``fatal`` is a read
#: that must not be reported as finished: the provider refused us, our credential is dead, or we do
#: not understand what happened, and the runtime has a reaction for each.
#
#: ``itemGone`` is the exception, and it is the one that would wedge a Connection. A ``404`` on an
#: object the provider has genuinely deleted answers ``404`` **for ever**, so ending the read on it
#: means every later read ends the same way and the Connection never syncs again. So it completes —
#: with the fact carried back on the ``done`` frame, so our side denies the deletion permit and the
#: absence of the other objects is not read as evidence anybody may delete on
#: [``vendored/vendored-read.ts``, ``SourceSession.markIncomplete``].
READ_ENDING_KINDS = frozenset({"throttled", "credentialStale", "needsReconnect", "cursorInvalid", "retry", "forbidden", "fatal", "unretrievable"})

#: Incompleteness reasons past this many are counted rather than kept. A read that stepped over four
#: thousand deleted objects has told us everything it can with the first sixty-four and the number.
#:
#: ⚠⚠ **It bounds only the *incompleteness* side, and that separation is the whole point.** One cap
#: over both was a hole: sixty-five swallowed ``404``s filled it, and the ``429`` that arrived next
#: was counted rather than kept — so the read **completed**, the provider's *stop* was never reported,
#: the bucket was never paused and the backoff never ran. A read-ending failure is never dropped: the
#: ledger keeps one entry per kind and a count beside it, which is nine entries at the very most.
_MAX_INCOMPLETE = 64

#: **The refusals a content call may answer with and cost the read nothing**. Permanent, every one of them: this provider will answer the same way for this object for
#: ever, so re-reading it is not a thing a later pass could fix. A transient failure is *not* here —
#: a ``503`` on a content call still ends the read, because the next pass would have got the body.
_CONTENT_REFUSALS = frozenset({400, 403, 404})


class Answer(NamedTuple):
    """**One answer from a provider, in the terms the content-call exemption reads it with.**

    ⚠ Built by ``vendor_client``, which is the module that has ``httpx`` — this one deliberately
    does not [see ``_vendor_exception_outcome``], and a ledger reaching into ``request.url.params``
    would have given it the shape of a dependency it cannot import. ``path`` and ``query`` are the
    **request's**, not the response's, and ``body`` is the request body the provider was sent.
    """

    status: int
    method: str
    path: str
    query: list[tuple[str, str]]
    body: bytes


class ContentCalls(NamedTuple):
    """**Which of a Source's calls fetch the content of an object it has already listed**.

    Declared on the Source's own ``VENDORED_SOURCES`` row, because which call is which is provider
    knowledge and the boundary has none: this side of the wire sees a method and a URL.

    ``paging_parameter`` is the field a **continuation** of one of those calls carries, such as
    Notion's ``start_cursor``. ``calls`` are written the way the spec writes them —
    ``"GET /v1/blocks/{id}/children"`` — and a ``{…}`` segment matches exactly one path segment.

    ⚠ **A pattern is the whole path, anchored at the root.** A pattern that starts mid-path matches
    nothing at all, silently.

    ⚠ Both fields together or neither. A declaration without a paging parameter would exempt a
    *truncated* body as readily as a whole one, which is the one thing this must never do.
    """

    paging_parameter: str
    calls: tuple[str, ...]

    def covers(self, method: str, path: str) -> bool:
        """Whether one of the declared calls is the call that was just made.

        ⚠ Segment by segment, and the segment counts must agree — a glob would let
        ``/v1/blocks/a/b/children`` match a pattern written for one id, and *which call is this* is
        the question the whole exemption hangs off. The path is the decoded one httpx gives us, so a
        provider id carrying an encoded ``/`` matches nothing and is therefore not exempt, which is
        the safe direction.
        """
        actual = path.strip("/").split("/")
        for pattern in self.calls:
            wanted_method, _, wanted_path = pattern.partition(" ")
            wanted = wanted_path.strip("/").split("/")
            if (
                method.upper() == wanted_method.upper()
                and len(wanted) == len(actual)
                and all(w.startswith("{") or w == a for w, a in zip(wanted, actual))
            ):
                return True
        return False


def _past_the_first_page(value: object) -> bool:
    """Whether a paging parameter's value says *this is not the first page*.

    ⚠⚠ **Present is a continuation; the one exception is a literal zero.** Both readings the spec
    asks for fall out of that and neither is a guess about the *value*: Notion's ``start_cursor`` is
    an opaque string that is only ever sent on a continuation, while an offset beginning at ``0``
    is still its first page.

    ⚠ Reading a number out of the value — ``float(v) > 0`` — was the first shape of this and both
    review axes called it: a cursor that happened to parse as ``0`` or a negative number would have
    been read as a *first page* and its truncated body exempted, which is the one thing this must
    never do. Every misreading left is the other way round: ``startAt=-1`` or ``startAt=0.0`` is
    treated as a continuation and the read ends, which costs one read and no files.
    """
    return value is not None and str(value).strip() not in ("", "0")


def _is_continuation(parameter: str, query: list[tuple[str, str]], body: bytes) -> bool:
    """Whether a request carries the Source's paging parameter — in the query, or in a JSON body.

    ⚠ **The body is read too, and it is not an extra.** Notion's ``POST /v1/databases/{id}/query``
    carries its ``start_cursor`` in the body, so a rule that looked only at the query string would
    exempt exactly the truncated database read this distinction exists to record.
    """
    for name, value in query:
        if name == parameter:
            return _past_the_first_page(value)
    if not body:
        return False
    try:
        parsed = json.loads(body)
    except (ValueError, UnicodeDecodeError):  # as `_throttle_hidden_in_the_body` reads a body
        return False
    return isinstance(parsed, dict) and parameter in parsed and _past_the_first_page(parsed[parameter])


def _positive(value: object) -> int | None:
    """A positive, finite number or nothing — of whatever unit the caller is holding.

    ⚠ The Runtime's own rule, and it was bought in production: ``Number("") === 0`` turned a
    provider's *stop* into a hot retry once already. A wait that is not positive is **absent**, never zero.
    """
    if value is None:
        return None
    try:
        number = int(float(value))  # type: ignore[arg-type]
    except (TypeError, ValueError, OverflowError):
        return None
    return number if number > 0 else None


def _header(headers: dict[str, str], name: str) -> str | None:
    """One header by its lowercase name. A provider's casing is its own business."""
    for sent, value in headers.items():
        if sent.lower() == name:
            return value
    return None


def _retry_after_ms(headers: dict[str, str]) -> int | None:
    """How long a provider asked us to wait, from the headers that say so.

    ``Retry-After`` in seconds is the standard one, and it is the only one whose unit is specified
    anywhere. ``X-RateLimit-Requests-Reset`` is here beside it for one reason: it is what Linear
    sends *instead* of a ``Retry-After``, in **epoch milliseconds**, and the fork's own
    ``linear._parse_reset_header`` reads exactly that header and treats it exactly that way.

    ⚠ **The generic ``X-RateLimit-Reset`` is deliberately not read.** Its unit is per-provider —
    epoch seconds for some, seconds-from-now for others, epoch milliseconds for a few — so reading
    it means guessing, and a guess that lands short answers a provider's *stop* with a hot retry
    while a guess that lands long stalls a read for a day. A wait we cannot name is **absent**, and
    an absent wait is the runtime's own backoff, which is a number somebody chose.
    """
    retry_after = _header(headers, "retry-after")
    if retry_after is not None:
        seconds = _positive(retry_after)
        if seconds is not None:
            return seconds * 1000

    reset = _header(headers, "x-ratelimit-requests-reset")
    if reset is not None:
        epoch_ms = _positive(reset)
        if epoch_ms is not None:
            return _positive(epoch_ms - time.time() * 1000)

    return None


def _throttle_hidden_in_the_body(body: bytes) -> bool:
    """Whether a body says *rate limited* under a status that does not.

    ⚠ **Both shapes are the vendor's own**, transcribed rather than invented, because a status alone
    cannot see either: ``http_helpers._is_rate_limit_disguised_as_400`` reads the OAuth-style
    ``error_description`` (Zoho answers a throttle as ``400``), and ``linear._is_graphql_rate_limited``
    reads a GraphQL error's ``extensions.code`` (Linear answers one as ``400`` too). Without this a
    Linear throttle would be filed as ``fatal`` — the one outcome that must stay loud, spent on the
    one failure the Runtime knows exactly what to do with.
    """
    if not body:
        return False
    try:
        parsed = json.loads(body)
    except (ValueError, UnicodeDecodeError):
        return False
    if not isinstance(parsed, dict):
        return False

    for error in parsed.get("errors") or ():
        extensions = error.get("extensions") if isinstance(error, dict) else None
        if isinstance(extensions, dict) and str(extensions.get("code", "")).upper() == "RATELIMITED":
            return True

    described = str(parsed.get("error_description", "")).lower()
    return "too many requests" in described or "rate limit" in described


def outcome_for_answer(status: int, headers: dict[str, str], body: bytes) -> dict[str, Any] | None:
    """The Runtime's name for one answer the boundary handed a vendored Source, or ``None``.

    ⚠ **A status the Runtime has no complaint about is not a failure of any kind**, so a ``2xx``
    answers ``None`` and nothing is recorded. Everything else is a request that did not get what it
    asked for, whatever the Source then decided to do about it.

    The mapping is the same table every native Source's classifier writes by hand, and it is written
    once here because a vendored Source has no classifier of its own — its plugin passes the
    worker's verdict through [``vendored/vendored-errors.ts``].

    ⚠ **The name is positionless, and the *gate* is not —.** This function still maps
    a status to a word with no idea which call produced it: a ``404`` is ``itemGone`` wherever it
    happened, and a ``400`` is ``fatal``. That nothing anywhere knows
    *which request it was*. a Source's own row declares which of its calls fetch an
    object's **content**, and ``FailureLedger`` uses that to decide whether a permanent refusal is
    worth recording at all. The knowledge is the Source's, so it lives on the
    Source's row; the naming stays here, blind, and the two are not mixed.

    ⚠ What is still *not* here is Calendar's kind of branch — ``410`` as ``cursorInvalid`` on one
    call and ``itemGone`` on another. Every one of these outcomes reaches the
    runtime as a statement about the **read** (a vendored Source has no per-object continuation to
    offer), where ``itemGone`` and ``cursorInvalid`` would be reacted to identically anyway. The day
    a vendored Source stores a real cursor. is the day that changes.
    """
    if 200 <= status < 300 or status == 304:
        # ⚠ **`304 Not Modified` is a normal answer to a conditional request**, and the whole point
        # of making one: the object is unchanged and the provider saved us the body. Filing it as a
        # failure would end a read for doing the cheap thing. Every other `3xx` stays a failure —
        # the transport refuses redirects rather than following them, so one
        # arriving here is a request that did not get what it asked for.
        return None

    if status == 429 or _throttle_hidden_in_the_body(body):
        wait = _retry_after_ms(headers)
        reason = f"the provider is rate limiting this account ({status})"
        # A provider can name which of its several ceilings was hit. That name is the only part of
        # the answer that tells an operator whether the wait is app-wide or per Connection. No
        # per-provider branch: a header nobody else sends costs nothing to read.
        why = _header(headers, "ratelimit-reason")
        if why:
            reason = f"{reason}: {why}"
        outcome: dict[str, Any] = {"kind": "throttled", "reason": reason}
        if wait is not None:
            outcome["retryAfterMs"] = wait
        return outcome

    if status == 401:
        return {"kind": "credentialStale", "reason": "the provider refused the token (401)"}
    if status == 403:
        return {"kind": "forbidden", "reason": "the provider refused access to this object (403)"}
    if status == 404:
        return {"kind": "itemGone", "reason": "the provider no longer has this object (404)"}
    if status == 408:
        return {"kind": "retry", "reason": "the provider timed out the request (408)"}
    if status >= 500:
        return {"kind": "retry", "reason": f"the provider answered {status}"}
    return {"kind": "fatal", "reason": f"the provider answered {status}"}


def _vendor_exception_outcome(error: BaseException) -> dict[str, Any] | None:
    """The Runtime's name for one of the **vendor's own** exception types, or ``None``.

    ⚠ **Imported here rather than at module scope, and refused silently when absent.** This package
    runs in workers with no fork on them at all [``sources/vendored.py``], and an exception raised in
    one of those cannot be one of theirs — so a missing import is an answer, not an error.
    """
    try:
        from airweave.domains.sources.exceptions import (
            SourceAuthError,
            SourceEntityForbiddenError,
            SourceEntityNotFoundError,
            SourceError,
            SourceRateLimitError,
            SourceServerError,
        )
    except ImportError:
        return None

    # ⚠ Most specific first. `SourceTokenRefreshError` is a `SourceAuthError`, and every one of
    # these is a `SourceError`, so an `isinstance` chain in the wrong order files everything as
    # `fatal` and looks like it works.
    # ⚠ Their class name rides in every reason below, and it is not decoration: it is the only thing
    # in the outcome that says *their* code classified this. A reason without it reads identically
    # whether the verdict came from their `raise_for_status` or from a status we read ourselves, and
    # those are two different claims about where the provider knowledge lives.
    named = type(error).__name__
    if isinstance(error, SourceAuthError):
        # Their own docstring: *"401 after token refresh attempt → abort sync"*. The Runtime owns
        # what that costs the Connection — one renewal, then `needs_reconnect` — and this says only
        # that the token is no good.
        return {"kind": "credentialStale", "reason": f"the Source raised {named}: {error}"}
    if isinstance(error, SourceRateLimitError):
        wait = _positive(getattr(error, "retry_after", None))
        outcome: dict[str, Any] = {"kind": "throttled", "reason": f"the Source raised {named}: {error}"}
        if wait is not None:
            # ⚠ Seconds on their side, milliseconds on ours. Their `retry_after` is what
            # `_parse_reset_header` computed from the provider's own reset header, so this is the
            # provider's number travelling through their code into ours.
            outcome["retryAfterMs"] = wait * 1000
        return outcome
    if isinstance(error, SourceServerError):
        return {"kind": "retry", "reason": f"the Source raised {named}: {error}"}
    if isinstance(error, SourceEntityForbiddenError):
        return {"kind": "forbidden", "reason": f"the Source raised {named}: {error}"}
    if isinstance(error, SourceEntityNotFoundError):
        return {"kind": "itemGone", "reason": f"the Source raised {named}: {error}"}
    if isinstance(error, SourceError):
        # ⚠ The rest of their hierarchy — a creation failure, a validation failure, a per-entity
        # skip that escaped, an unexpected redirect — is *we do not understand this*, and that is
        # the one answer that must stay loud rather than being filed as a per-object skip.
        return {"kind": "fatal", "reason": f"the Source raised {named}: {error}"}
    return None


def _httpx_exception_outcome(error: BaseException) -> dict[str, Any] | None:
    """The Runtime's name for one of **httpx's** exception types, or ``None``.

    Not every vendored Source calls the vendor's ``raise_for_status``; plenty call httpx's own off
    the response we built, and a ``HTTPStatusError`` carries the response, so the same table answers
    it. The transport errors are ours — see ``vendor_client.ChannelRequestRefused``.
    """
    try:
        import httpx
    except ImportError:
        return None

    from .vendor_client import ChannelRequestRefused  # local: it imports httpx

    if isinstance(error, ChannelRequestRefused):
        # ⚠ Never `retry`. A destination the Runtime refused, a body over the ceiling or an aborted
        # read are not a provider having a bad ten minutes, and answering them with a retry would
        # spend the whole ladder on a request that cannot ever be performed.
        return {"kind": "fatal", "reason": str(error)}
    if isinstance(error, httpx.HTTPStatusError):
        response = error.response
        headers = {name: value for name, value in response.headers.items()}
        try:
            body = response.content
        except Exception:  # noqa: BLE001 — a body we cannot read is a body that says nothing
            body = b""
        return outcome_for_answer(response.status_code, headers, body)
    if isinstance(error, httpx.TimeoutException):
        return {"kind": "retry", "reason": f"the request timed out: {error}"}
    if isinstance(error, httpx.RequestError):
        return {"kind": "retry", "reason": f"the request did not complete: {type(error).__name__}: {error}"}
    return None


def outcome_for_exception(error: BaseException) -> dict[str, Any] | None:
    """The Runtime's name for whatever a Source raised, or ``None`` when there is not one.

    ``None`` is the honest answer for an exception this table does not know, and the caller turns it
    into ``fatal`` carrying the exception's own message — *we do not understand this* stays loud.
    """
    return _vendor_exception_outcome(error) or _httpx_exception_outcome(error)


@dataclass(frozen=True)
class _Entry:
    """One failure the boundary saw, and the call it happened in."""

    outcome: dict[str, Any]
    where: str

    @property
    def kind(self) -> str:
        return str(self.outcome.get("kind"))


class FailureLedger:
    """**What the boundary saw, and whether the Source ever surfaced it.** One per read.

    Written to by the shim (every answer, and every request the Runtime refused), cleared in one
    narrow case by the token provider, and read once by ``run.run_one_job`` after a Source's
    generator has ended on its own terms. See this module's header for why it exists.

    ## ⚠⚠ Two sides, bounded separately, and the read-ending one is never dropped

    A read-ending failure is kept as **one entry per kind plus a count** — nine entries at the very
    most, because the vocabulary is nine words long — so no flood of anything can crowd one out and
    ``unanswered`` sees a failure whenever one was ever recorded. The counts are what make
    ``credential_renewed`` exact: a refresh answers one ``401``, and the ledger knows how many are
    still outstanding without having to keep them all.

    The incompleteness side is a list of reasons and is capped, because those are prose for a log
    line rather than a decision, and the sixty-fifth says nothing the first did not.
    """

    def __init__(self) -> None:
        #: One remembered entry per read-ending kind — the **first** of that kind, because that is
        #: the one `unanswered` reports — and how many of it were seen.
        self._ending: dict[str, _Entry] = {}
        self._counts: dict[str, int] = {}
        #: The kinds in the order they were first seen, so "the first failure" survives a `dict`.
        self._order: list[str] = []
        #: The failures that only cost the deletion permit. Prose, and therefore capped.
        self._incomplete: list[_Entry] = []
        self._incomplete_dropped = 0
        #: The Source's own content-call declaration, learned when its run is built.
        self._content_calls: ContentCalls | None = None
        #: Refusals on a content call's continuation — each one a body the Source read only half of. Only ever grows; ``run.run_one_job`` compares it between entities.
        self.half_read_bodies = 0
        self._allocation_errors: tuple[tuple[int, tuple[str, ...]], ...] = ()
        self._github_rate_limit = False

    def names_allocation_errors(self, errors: tuple[tuple[int, tuple[str, ...]], ...]) -> None:
        """Finite provider codes, supplied only by the trusted registered row."""
        self._allocation_errors = errors

    def reads_github_quota_headers(self, enabled: bool) -> None:
        """GitHub alone declares its primary-limit 403 header contract."""
        self._github_rate_limit = enabled

    def is_empty_github_repository(self, status: int, body: bytes, method: str, path: str, *, has_query: bool = False) -> bool:
        """Only initial GitHub commit resolution has the reviewed successful-empty 409."""
        segments = path.strip("/").split("/")
        if not self._github_rate_limit or status != 409 or method != "GET" or has_query or len(segments) != 5 or segments[0] != "repos" or segments[3] != "commits" or not all(segments):
            return False
        try:
            value = json.loads(body)
        except (ValueError, UnicodeDecodeError):
            return False
        if not isinstance(value, dict):
            return False
        error = value.get("error")
        return value.get("code") == "EMPTY_REPOSITORY" or isinstance(error, dict) and error.get("code") == "EMPTY_REPOSITORY"

    def allocation_failure(self, status: int, headers: dict[str, str], body: bytes) -> dict[str, Any] | None:
        if self._github_rate_limit and status == 403 and _header(headers, "x-ratelimit-remaining") == "0":
            wait = _retry_after_ms(headers)
            reset = _header(headers, "x-ratelimit-reset")
            if wait is None and reset is not None and reset.isascii() and reset.isdigit() and len(reset) <= 16:
                wait = _positive(int(reset) * 1000 - time.time() * 1000)
            if wait is not None:
                return {"kind": "throttled", "reason": "the GitHub allocation is exhausted", "retryAfterMs": wait}
        codes = next((codes for declared_status, codes in self._allocation_errors if declared_status == status), ())
        if not codes:
            return None
        try:
            value = json.loads(body)
        except (ValueError, UnicodeDecodeError):
            return None
        entries = value if isinstance(value, list) else [value]
        if not any(isinstance(entry, dict) and (entry.get("errorCode") in codes or entry.get("code") in codes) for entry in entries):
            return None
        wait = _retry_after_ms(headers)
        return {"kind": "throttled", "reason": "the provider allocation is exhausted", **({"retryAfterMs": wait} if wait is not None else {})}

    def reads_content_with(self, calls: ContentCalls | None) -> None:
        """**Which of this Source's calls fetch an object's content**.

        Handed over by ``sources/vendored.py`` when the run is built — before the run's first request
        and therefore before any ``observed``, because that is the first moment anything knows which
        Source this read is: the ledger is one per read and this object exists before the job frame
        has been parsed [``run._Services``].

        And every row has it until issues 34, 36 and 37.
        """
        self._content_calls = calls

    def observed(self, outcome: dict[str, Any] | None, what: str, answer: Answer | None = None) -> None:
        """Record one failure the Runtime named, against the call it happened in.

        ``answer`` is the provider's answer and the request that earned it, given by
        ``vendor_client`` whenever there was one and absent for a request that reached no provider at
        all. It is what ``_exempt_content_refusal`` reads.
        """
        if outcome is None:
            return
        if answer is not None and self._exempt_content_refusal(outcome, answer):
            return
        if answer is not None and self._half_read_body(answer):
            self.half_read_bodies += 1
        entry = _Entry(outcome, what)
        if entry.kind in READ_ENDING_KINDS:
            if entry.kind not in self._ending:
                self._ending[entry.kind] = entry
                self._order.append(entry.kind)
            self._counts[entry.kind] = self._counts.get(entry.kind, 0) + 1
            return
        if len(self._incomplete) >= _MAX_INCOMPLETE:
            self._incomplete_dropped += 1
            return
        self._incomplete.append(entry)

    def _exempt_content_refusal(self, outcome: dict[str, Any], answer: Answer) -> bool:
        """**Whether this refusal is one the read may carry on from**.

        A permanent refusal — ``400``, ``403``, ``404`` — on the **first page** of a call the Source's
        row declared as fetching an object's content. Notion answers ``400`` on every block type it
        has no API for. four thousand of them in one pass of RnD's workspace. The
        object lands with what could be read, and the *listing* that named it was not refused.

        ⚠⚠ **The first page only, and that is the whole safety of it.** A refusal on a continuation
        — the request carries the row's paging parameter — is a body half read, and a half-read body
        landing as a whole one is a silent truncation on somebody's disk.

        ⚠ **A throttle is never exempt, whatever status it wore.** ``outcome_for_answer`` names a
        throttle before it names any refusal, so a rate limit Zoho or Linear answered as a ``400`` is
        already ``throttled`` by the time this runs — and a content call is no more exempt from a
        provider's *stop* than any other call. Transient failures are not in ``_CONTENT_REFUSALS`` for the same
        reason: the next pass would have got the body, so throwing this read away costs nothing but
        time.
        """
        calls = self._content_calls
        if calls is None or answer.status not in _CONTENT_REFUSALS or outcome.get("kind") == "throttled":
            return False
        return calls.covers(answer.method, answer.path) and not _is_continuation(
            calls.paging_parameter, answer.query, answer.body
        )

    def _half_read_body(self, answer: Answer) -> bool:
        """A failed answer to a content call's **continuation**: the Source has the first part of a
        body and, isolating its errors per object, will yield the object over that part alone."""
        calls = self._content_calls
        return calls is not None and calls.covers(answer.method, answer.path) and _is_continuation(
            calls.paging_parameter, answer.query, answer.body
        )

    def credential_renewed(self) -> None:
        """The Source answered a dead token the only way it still can — so **one** entry is answered.

        ⚠ **Only ``credentialStale``, and only one of them.** ``force_refresh()`` is the vendor's own
        ``401`` branch (``linear.py`` calls it, rewrites its header and retries the same request),
        and a Source calls it *in reaction to a ``401`` it has just seen* — so it answers one
        refusal, and the rest stay outstanding.

        ⚠⚠ **Clearing every ``credentialStale`` was a deletion.** Two collections each meeting a
        ``401``, both swallowed by their per-collection isolation, and one renewal in between: a
        blanket clear left the ledger empty, the read ended ``done`` over a prefix, an
        ``alwaysFull`` read that ends earns the deletion permit, and every file behind the first
        ``401`` was deleted.

        ⚠ **And a renewal with nothing to answer is a no-op.** A Source may refresh proactively, or
        twice, or before it has met a ``401`` at all; none of those forgives a refusal that was never
        answered, and none of them may reach into another kind's count.
        """
        outstanding = self._counts.get("credentialStale", 0)
        if outstanding == 0:
            return
        self._counts["credentialStale"] = outstanding - 1
        if outstanding == 1:
            self._ending.pop("credentialStale", None)
            self._order.remove("credentialStale")

    def forget(self) -> None:
        """Discard everything recorded so far. **For our own probe Sources only.**

        ⚠ A vendored Source cannot reach this: it is handed a client, a token provider, a logger and
        a config, and never the services object this ledger hangs off. The probes in
        ``sources/vendored.py`` provoke statuses on purpose — that is what they are for — and this
        is how they say so rather than being reported as broken reads.
        """
        self._ending.clear()
        self._counts.clear()
        self._order.clear()
        self._incomplete.clear()
        self._incomplete_dropped = 0

    def _outstanding(self) -> list[str]:
        """The read-ending kinds still unanswered, in the order they were first seen."""
        return [kind for kind in self._order if self._counts.get(kind, 0) > 0]

    def unanswered(self) -> NamedFailure | None:
        """The outcome a read that ended *normally* must report instead, or ``None``.

        The **first** read-ending kind seen, because it is the one that truncated the read; a later
        ``forbidden`` reported over an earlier ``throttled`` would hide the provider's *stop* behind
        an object we could not see. The rest are counted, so the reason says how much of the read
        went this way. ``itemGone`` is never one of these — see ``READ_ENDING_KINDS``.
        """
        outstanding = self._outstanding()
        if not outstanding:
            return None
        first = self._ending[outstanding[0]]
        others = sum(self._counts[kind] for kind in outstanding) - 1
        more = "" if others == 0 else f" (and {others} further failed request(s))"
        reason = (
            f"{first.outcome.get('reason', 'a request failed')} — {first.where}{more}; the Source did not "
            "report it, so this read ended over part of the corpus rather than all of it"
        )
        return NamedFailure(
            first.kind,
            reason,
            retry_after_ms=first.outcome.get("retryAfterMs"),
            code=first.outcome.get("code"),
        )

    def incomplete(self) -> list[str]:
        """What a read that **completed** must still admit, so nothing may be deleted from it.

        The failures that are not read-ending: today that is ``itemGone`` and only ``itemGone``. Each
        becomes a `markIncomplete` reason on our side of the wire, which downgrades the read's
        coverage — the objects it did not reach are not evidence anybody may delete on.

        ⚠ Empty when the read is going to fail anyway: `unanswered` already refuses the permit, and
        two statements about the same read would be one of them repeated.
        """
        if self._outstanding():
            return []
        seen: list[str] = []
        for entry in self._incomplete:
            reason = f"{entry.outcome.get('reason', 'a request failed')} — {entry.where}"
            if reason not in seen:
                seen.append(reason)
        if self._incomplete_dropped:
            seen.append(f"and {self._incomplete_dropped} further failed request(s) the ledger did not keep")
        return seen
