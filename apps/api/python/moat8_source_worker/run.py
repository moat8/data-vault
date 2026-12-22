"""One job, start to finish. Everything policy-shaped stays on the other side of the wire.

The worker is a dumb executor with two inputs and one output [spec — "The boundary, and what
crosses it"]: it does not retry, does not back off, does not meter, does not renew and holds no
opinion about how many reads are in flight. It reads a job, resolves a name, drains a generator,
and reports one of two endings.

⚠ **The one thing it can do is ask the runtime to perform a request**. That is not an
exception to the sentence above — it is the same sentence: the Source Runtime performs the request,
and this process only carries it. ``RequestBridge`` is started after the job frame and closed on
every route out, because a bridge left running is a Source still waiting for an answer.
"""

from __future__ import annotations

import json
import sys
import traceback
from typing import Any, Callable

from .channel import FrameTooLarge, Inbound, Outbound
from .failures import FailureLedger, outcome_for_exception
from .outcomes import NamedFailure
from .registry import JobRequest, registered_names, resolve
from .request_bridge import RequestBridge
from .token import ChannelTokenProvider

__all__ = ["run_one_job"]


class _Services:
    """The worker's own half of ``registry.WorkerServices``.

    ⚠ ``vendor_client`` is imported **here**, inside the call, and not at module scope: it imports
    ``httpx``, which arrives with the fork rather than with this package [python/README.md — "no
    dependencies of its own"]. A worker running one of the fixture yielders must not fail to start
    because a module it never uses could not be imported.

    ⚠ ``token`` is imported at module scope by contrast, because it imports nothing but this
    package: the fork is reached lazily inside one property of it. That is what lets a
    fixture Source exercise the token path on a machine with no checkout.
    """

    def __init__(self, bridge: RequestBridge) -> None:
        self._bridge = bridge
        self._auth: ChannelTokenProvider | None = None
        # One per read, shared by the client and the token provider, read once at the end of the
        # job.
        self._failures = FailureLedger()

    def http_client(self, *, runtime_signed: bool = False) -> Any:
        """A fresh client for this read. Every call it makes travels back across the channel."""
        from .vendor_client import ChannelHttpClient

        return ChannelHttpClient(self._bridge, failures=self._failures, authority=self.auth() if runtime_signed else None)

    def auth(self) -> ChannelTokenProvider:
        """This read's token provider — one, however many times it is asked for."""
        if self._auth is None:
            self._auth = ChannelTokenProvider(self._bridge, failures=self._failures)
        return self._auth

    def failures(self) -> FailureLedger:
        """What the boundary saw and the Source never surfaced. See ``failures.FailureLedger``."""
        return self._failures


# A group of a group of a group is a shape nothing here produces; the cap is so that a cycle or a
# pathological nesting cannot turn a failure report into a hang.
_MAX_GROUP_DEPTH = 8
# Enough to see the pattern. A hundred identical timeouts is not a hundred pieces of information.
_MAX_LEAVES_NAMED = 5


def _leaves(error: BaseException, depth: int = 0) -> list[BaseException]:
    """Every real exception inside ``error``, with the group envelopes removed.

    ⚠ Duck-typed on ``.exceptions`` rather than written against ``BaseExceptionGroup``, which is
    3.11. This package's floor is what its code needs and nothing here needs 3.11.
    """
    nested = getattr(error, "exceptions", None)
    if depth >= _MAX_GROUP_DEPTH or not isinstance(nested, (tuple, list)) or not nested:
        return [error]
    found: list[BaseException] = []
    for sub in nested:
        found.extend(_leaves(sub, depth + 1) if isinstance(sub, BaseException) else [])
    return found or [error]


def _fatal_reason(error: BaseException) -> str:
    """What the runtime is told about an exception the worker has no name for.

    ⚠⚠ **The envelope is not the failure, and for a while this is all an operator saw.** Both
    ``httpx`` and ``anyio`` run a request inside a ``TaskGroup``, so an exception raised anywhere
    under one arrives wrapped — and a boundary violation, the loudest thing this worker can produce,
    reached the runtime as ``ExceptionGroup: unhandled errors in a TaskGroup (1 sub-exception)``.
    The sandbox's own sentence, which names the blocked call and cites the decision, went only to
    standard error. Nobody reading an outcome would have known what had happened.

    So the envelopes are removed and the leaves are named. The traceback still goes to standard
    error, where a person reads it, and never into the frame.

    ⚠ What this does **not** do: name an outcome. It is the *fallback* — reached only after
    ``_outcome_of`` has walked the same leaves and found nothing in the vendor's or httpx's families
    that this runtime has a word for. *We do not
    understand this* is the one answer that must stay loud, and this is what it says.
    """
    leaves = _leaves(error)
    named = "; ".join(f"{type(leaf).__name__}: {leaf}" for leaf in leaves[:_MAX_LEAVES_NAMED])
    if len(leaves) == 1 and leaves[0] is error:
        return named
    more = "" if len(leaves) <= _MAX_LEAVES_NAMED else f" (and {len(leaves) - _MAX_LEAVES_NAMED} more)"
    if len(leaves) == 1:
        return f"{named} (raised inside {type(error).__name__})"
    return f"{type(error).__name__} of {len(leaves)}: {named}{more}"


def _outcome_of(error: BaseException) -> dict[str, Any] | None:
    """The runtime's own name for whatever was raised, found through the group envelopes.

    ⚠⚠ **The envelope is not the failure here either.** ``httpx`` and ``anyio`` run a request inside
    a ``TaskGroup``, so a ``SourceRateLimitError`` raised under one arrives wrapped — and a table
    that matched on the envelope would file every throttle, every dead credential and every refusal
    as ``fatal``. The same leaves ``_fatal_reason`` names are the ones asked here, in order, and the
    first leaf with a name wins: a group carrying one real failure and four cancellations must be
    reported as the failure.

    ⚠ A ``NamedFailure`` inside a group is honoured too. A task group's envelope is the one place it
    can still be hidden, and unwrapping is what keeps that true under ``httpx``.
    """
    for leaf in _leaves(error):
        if isinstance(leaf, NamedFailure):
            return leaf.as_outcome()
        named = outcome_for_exception(leaf)
        if named is not None:
            return named
    return None


def _json_bytes(value: Any) -> int:
    # Count encoded pieces without assembling another copy of the entire oversized entity.
    encoder = json.JSONEncoder(ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    return sum(len(part.encode("utf-8")) for part in encoder.iterencode(value))


def _entity_size_diagnostics(entity: Any) -> dict[str, Any]:
    """Only fixed labels, sizes and counters; even provider field names can be private."""
    if not isinstance(entity, dict):
        return {"entity_type": "other"}
    raw_sidecar = entity.get("moat8")
    sidecar = raw_sidecar if isinstance(raw_sidecar, dict) else {}
    raw_fields = sidecar.get("fields")
    fields = raw_fields if isinstance(raw_fields, list) else []
    entity_type = sidecar.get("entityType")
    content = entity.get("content")
    parts = ("content", "moat8", "properties", "properties_text", "property_entities")
    sizes = {key: _json_bytes(entity[key]) if key in entity else 0 for key in parts}
    sizes["other"] = _json_bytes({key: value for key, value in entity.items() if key not in parts})
    details = {
        "entity_type": entity_type if entity_type in ("NotionPageEntity", "NotionDatabaseEntity") else "other",
        "content_utf8_bytes": len(content.encode("utf-8")) if isinstance(content, str) else None,
        "json_value_bytes": sizes,
        "sidecar_fields_count": len(fields),
        "sidecar_content_copies": sum(
            1 for field in fields
            if isinstance(field, dict) and field.get("field") == "content"
            and isinstance(content, str) and field.get("value") == content
        ),
    }
    for key in ("content_blocks_count", "max_depth"):
        count = entity.get(key)
        if type(count) is int and 0 <= count <= 2**53 - 1:
            details[key] = count
    return details


def _job_from_frame(frame: dict[str, Any]) -> JobRequest:
    kind = frame.get("kind")
    if kind != "job":
        raise NamedFailure("fatal", f"the worker expected a job frame first and was sent {kind!r}")
    source = frame.get("source")
    if not isinstance(source, str) or not source:
        raise NamedFailure("fatal", "the job named no Source")
    # Strings only, and dropped rather than refused if the runtime sent something else — the same
    # leniency `done`'s own `incomplete` list is parsed with on the other side of the wire. Absent
    # entirely is a stale runtime still speaking protocol 3; the `started` frame is what catches that.
    raw_selection = frame.get("selection")
    selection = [item for item in raw_selection if isinstance(item, str)] if isinstance(raw_selection, list) else []
    # Only the literal `true` is experimental; anything else runs under the ordinary caps.
    return JobRequest(
        source=source,
        config=frame.get("config"),
        cursor=frame.get("cursor"),
        selection=selection,
        experimental=frame.get("experimental") is True,
        deferred_files=frame.get("deferred_files") is True,
    )


async def run_one_job(
    inbound: Inbound,
    outbound: Outbound,
    before_run: Callable[[JobRequest], None] = lambda _job: None,
) -> None:
    """Read the job, stream its entities, and end on exactly one of ``done`` or ``failed``.

    Both endings are a *frame*, and the process exits 0 for either: the outcome is the payload, and
    an exit code is only ever read by the runtime when no ending arrived at all. ⚠ Anything raised
    that is not a ``NamedFailure`` becomes ``fatal`` carrying the exception's message — its **leaf**
    message, see ``_fatal_reason``, because ``httpx`` and ``anyio`` wrap everything in a task group
    and the envelope says nothing. The traceback goes to standard error, where a person reads it,
    and never into the frame, where the runtime would be tempted to parse it.

    ``before_run`` is handed the job before the Source is resolved — where ``__main__`` lowers the
    caps for an experimental read, before a line of the vendor's runs for it.
    """
    # ⚠ Built before the `try` and closed in the `finally`, so that every route out of this
    # function — an outcome, an unexpected exception, a cancellation — leaves nothing waiting on an
    # answer that is not coming.
    bridge = RequestBridge(inbound, outbound)
    services = _Services(bridge)
    try:
        job = _job_from_frame(await inbound.next_frame())
        before_run(job)
        # ⚠ Started **after** the job frame and never before it. `Inbound` delivers frames in
        # order to one queue, so a bridge routing from the start would consume the job itself.
        bridge.start()
        run = resolve(job.source)(job, services)
        entity_index = 0
        # ⚠⚠ **The entity yielded across a half-read body is withheld**. Notion meets a
        # refusal on a block-children continuation, logs it and yields the page over the part it
        # read. The ledger fails the read for it, but a failed read lands its tail [sync-by-chunk 02],
        # so that part would replace the whole file. The object being built when the continuation was
        # refused is the next one the Source yields; what it yields after that is whole.
        # ⚠ That holds for a Source that yields in order; one that builds objects concurrently may
        # withhold the wrong one.
        half_read = services.failures().half_read_bodies
        withheld = 0
        async for entity in run.entities():
            if services.failures().half_read_bodies > half_read:
                half_read = services.failures().half_read_bodies
                withheld += 1
                continue
            entity_index += 1
            try:
                outbound.send({"kind": "entity", "entity": entity})
            except FrameTooLarge as error:
                try:
                    details = {"entity_index": entity_index, **_entity_size_diagnostics(entity)}
                except (MemoryError, RecursionError):
                    details = {"entity_index": entity_index, "diagnostics_unavailable": True}
                raise FrameTooLarge(f"{error}; entity_size={json.dumps(details, separators=(',', ':'))}") from None
        # ⚠⚠ **A generator that ended on its own terms is not the same as a read that saw
        # everything**. The vendor's Sources isolate errors per entity
        # type — `linear.py` logs a failed collection and carries on with the next — so a provider
        # that refused half the corpus produces a generator that finishes quietly over a prefix, and
        # an `alwaysFull` read that finishes earns the deletion permit. What the boundary saw and
        # the Source never surfaced is reported here, in the runtime's own vocabulary, instead of
        # `done`.
        unanswered = services.failures().unanswered()
        if unanswered is not None:
            raise unanswered
        # ⚠ **And a read that completed may still owe the truth about what it did not see.** A
        # swallowed `itemGone` does not end the read — a permanently deleted object answers `404`
        # for ever, and ending on it would wedge the Connection into never syncing again — but the
        # read did not reach everything, so the fact rides back on the ending and our side denies
        # the deletion permit with it [`failures.FailureLedger.incomplete`, `vendored-read.ts`].
        incomplete = services.failures().incomplete()
        if withheld:
            # A read that ends ``done`` without the withheld objects must not earn the permit to
            # delete their files.
            incomplete = [*incomplete, f"{withheld} object(s) were half read and withheld"]
        # Before the frame rather than after it. The runtime begins tearing the worker down as soon
        # as it reads an ending, and fd 0 closing during that teardown is indistinguishable from
        # the runtime dying — which the reader thread answers with `os._exit(70)`. Setting the flag
        # first makes that window not exist.
        #
        # ⚠ No test fails if these two lines are swapped, and review checked: the window needs the
        # runtime to close fd 0 in the microseconds between the write and the flag, which it does
        # not do — it kills instead. So this is ordering kept because it is free and correct, not
        # because a failure was observed. Do not read it as covered.
        inbound.finished()
        outbound.send({"kind": "done", "cursor": run.cursor_out(), "incomplete": incomplete})
    except NamedFailure as failure:
        inbound.finished()
        outbound.send({"kind": "failed", "outcome": failure.as_outcome()})
    except BaseException as error:  # noqa: BLE001 — the runtime gets a name for everything
        inbound.finished()
        traceback.print_exc(file=sys.stderr)
        # **Their exception types, in our vocabulary**. Their Sources raise
        # `SourceAuthError`, `SourceRateLimitError`, `SourceServerError`, `SourceEntity*Error` — and
        # a `429` filed as `fatal` is a provider's *stop* answered by an abort instead of by the
        # bucket pause and the backoff the runtime already owns. What has no name is still `fatal`.
        named = _outcome_of(error)
        outcome = named if named is not None else {"kind": "fatal", "reason": _fatal_reason(error)}
        outbound.send({"kind": "failed", "outcome": outcome})
    finally:
        inbound.finished()
        await bridge.close()


def started_frame(pid: int, protocol: int) -> dict[str, Any]:
    return {"kind": "started", "pid": pid, "protocol": protocol, "sources": list(registered_names())}
