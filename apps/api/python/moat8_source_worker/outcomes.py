"""The Source Runtime's outcome vocabulary, restated on the Python side of the wire.

**Errors cross as data, never as a stack trace**. A traceback parsed on the TypeScript side would put
provider knowledge in two places and make every vendored failure a string-matching exercise; a
named outcome is the same thing every native Source already produces, so the runtime reacts to a
vendored read exactly as it reacts to Gmail's.

⚠ This tuple is a copy of ``SOURCE_OUTCOME_KINDS`` in
``apps/api/src/modules/ingestion/source-outcome.ts``, and a copy in a second language is a copy that
drifts. ``apps/api/test/vendored-worker-channel.test.ts`` reads this file and fails when the two
disagree, which is the only thing that makes the duplication safe.

A worker that dies is itself an outcome, but not one this module produces: the runtime names it,
because only the runtime can see a process that is no longer there to speak.
"""

from __future__ import annotations

from typing import Any

__all__ = ["OUTCOME_KINDS", "NamedFailure"]

OUTCOME_KINDS = (
    "retry",
    "throttled",
    "credentialStale",
    "needsReconnect",
    "cursorInvalid",
    "itemGone",
    "forbidden",
    "unretrievable",
    "fatal",
)


class NamedFailure(BaseException):
    """A read that failed in a way the runtime has a name for.

    Anything else a Source raises is not this, and the worker reports it as ``fatal`` with the
    exception's own message — the traceback goes to standard error, where a person reads it, and
    never into the frame, where code would be tempted to.

    Because the vendor's own error
    isolation would otherwise eat it.** Their Sources wrap each collection in a broad ``except
    Exception``. ``linear.py``'s ``_generate_entities_safe`` logs the failure, stops *that* entity
    type, and lets the generator carry on with the next one. That is a reasonable rule for a
    provider's error and a catastrophic one for ours. The concrete case is this ticket's: a ``401``
    reaches ``force_refresh()``, the Runtime refuses to renew an access-only credential, and this is
    what says so — swallowed, it becomes a read that ends ``done`` over a *prefix* of the corpus,
    which earns the deletion permit an ``alwaysFull`` Source's completion carries and deletes every
    file the walk never reached [`source-plugin.ts`, `linear/extractor.ts`].

    So the one exception type that means *the runtime must hear about this* is the one type fifty-odd
    thousand lines of somebody else's ``except Exception`` cannot catch. ``run.run_one_job`` catches
    it by name, ahead of its own ``except BaseException``, and turns it into the outcome it names.
    """

    def __init__(
        self,
        kind: str,
        reason: str,
        *,
        retry_after_ms: int | None = None,
        code: str | None = None,
    ) -> None:
        if kind not in OUTCOME_KINDS:
            raise ValueError(f"{kind!r} is not one of the runtime's outcomes: {', '.join(OUTCOME_KINDS)}")
        super().__init__(f"{kind}: {reason}")
        self.kind = kind
        self.reason = reason
        self.retry_after_ms = retry_after_ms
        self.code = code

    def as_outcome(self) -> dict[str, Any]:
        outcome: dict[str, Any] = {"kind": self.kind, "reason": self.reason}
        if self.retry_after_ms is not None:
            outcome["retryAfterMs"] = self.retry_after_ms
        if self.code is not None:
            outcome["code"] = self.code
        return outcome
