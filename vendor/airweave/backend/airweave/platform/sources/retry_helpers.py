"""Retry helpers for source connectors — **neutralised**, deliberately and in one file.

⚠⚠ **Nothing in this module retries anything any more, and that is the point.**

A Source runs in a worker whose HTTP client forwards each request to the host runtime.
The Runtime is where the
per-``(quota, provider account)`` request budget lives, where ``Retry-After`` is honoured, where a
throttle pauses the **whole** bucket rather than one call, and where the backoff ladder and its
attempt limit live.

Fifty-nine of this tree's sixty-two ``@retry`` decorators are fed from this module. Left as they
were, every one of them would have retried **underneath** that budget and that backoff:

* the extra requests are invisible to the budget — they are spent before the Runtime is asked for
  anything, so a Source could burn five requests where the ceiling had allowed one;
* the waiting would be done twice, by two ladders that cannot see each other, so a provider that
  said *stop* would be answered by up to five more calls per method **and then** by the Runtime's
  own retry of the whole read;
* and a failure that a decorator eventually re-raised would arrive at the Runtime with no trace of
  how many calls it had already cost.

So the ladder is switched off here rather than deleted at sixty-two call sites. **The decorators
stay in place, and they still run — they simply never fire**: every ``should_retry_*`` predicate
below answers ``False``, so ``tenacity`` makes exactly **one** attempt and, because all sixty-two
decorators carry ``reraise=True``, re-raises the original exception unchanged. What a Source's
caller sees is precisely what the first attempt raised, which the worker translates
into the Runtime's own outcome vocabulary.

⚠ **The exception classification did not move — it never lived here.** ``http_helpers.raise_for_status``
still turns a response into ``SourceAuthError`` / ``SourceRateLimitError`` / ``SourceServerError`` /
``SourceEntity*Error``, a Source's own in-method branches (``linear``'s ``401`` refresh and its
``400``-disguised ``RATELIMITED``) still run, and every one of those types still means what it
meant. Only the *waiting* is gone. This module's predicates were the only thing here that decided
whether to wait, and deciding that is now somebody else's job.

⚠ **Three decorators in this tree are outside the vendored worker path**:
``gmail._should_retry_gmail_request`` is a predicate local to
``gmail.py``, and ``calcom.py`` and ``document360.py`` carry **no** ``retry=`` argument at all, which
means tenacity's default and a retry on *any* exception. ``wait_rate_limit_with_backoff`` below
returns ``0`` so that the one of them which reaches it cannot spend wall-clock time; the other two
bring their own ``wait_exponential``. ``tests/unit/platform/sources/test_retries_are_neutralised.py``
takes a census, so a fourth is visible rather than discovered.

⚠ **A hand-rolled ladder is invisible to that census**, and there is one:
``sharepoint_online/client.py``'s ``_sp_get_with_retry`` loops and sleeps in plain Python with no
decorator at all. ``sharepoint_online`` cannot take the vendored path (its app-only mode holds its
own client secret and key below the client boundary), so it is named here rather than dealt with.

Restoring the ladder is restoring this file: each predicate's docstring below records exactly which
exceptions it used to answer ``True`` for — between them, ``SourceRateLimitError``,
``SourceServerError`` and httpx's ``HTTPStatusError``, ``ConnectTimeout``, ``ReadTimeout``,
``WriteTimeout``, ``PoolTimeout`` and ``ConnectError``.
"""

import logging
from typing import Callable

from tenacity import retry_if_exception

#: The one answer every predicate in this module gives. Named, so that a reader who greps for
#: ``return False`` finds the decision rather than fifty-eight of them.
_THE_RUNTIME_DOES_THE_WAITING = False


def should_retry_on_rate_limit(exception: BaseException) -> bool:
    """Never. A rate limit is the Runtime's to answer, and it answers it for the whole bucket.

    Used to be ``True`` for ``SourceRateLimitError``, a raw ``httpx.HTTPStatusError`` carrying
    ``429``, and Zoho's non-standard ``400`` "too many requests". All three still reach the caller
    as the exception they always were — see this module's docstring.
    """
    del exception
    return _THE_RUNTIME_DOES_THE_WAITING


def should_retry_on_server_error(exception: BaseException) -> bool:
    """Never. Used to be ``True`` for ``SourceServerError`` and a raw ``5xx`` ``HTTPStatusError``."""
    del exception
    return _THE_RUNTIME_DOES_THE_WAITING


def should_retry_on_timeout(exception: BaseException) -> bool:
    """Never. Used to be ``True`` for httpx's connect/read/write/pool timeouts and ``ConnectError``.

    ⚠ With an injected HTTP client, these arrive only as the shim's
    own translation of a request the Runtime could not perform — which the Runtime already knows
    about, having been the one that failed it.
    """
    del exception
    return _THE_RUNTIME_DOES_THE_WAITING


def should_retry_on_ntlm_auth(exception: BaseException) -> bool:
    """Never. Used to be ``True`` for a ``401`` from SharePoint 2019's NTLM connection reuse.

    ⚠ That connection pool does not exist here — ``sharepoint2019v2`` is out of scope for the
    vendored path entirely (it brings LDAP and NTLM below the client boundary).
    """
    del exception
    return _THE_RUNTIME_DOES_THE_WAITING


def should_retry_on_ntlm_auth_or_rate_limit_or_timeout(exception: BaseException) -> bool:
    """Never. The union of the three above, and answered the same way."""
    del exception
    return _THE_RUNTIME_DOES_THE_WAITING


def should_retry_on_rate_limit_or_timeout(exception: BaseException) -> bool:
    """Never — and this is the predicate **fifty-five** of the decorators are built on.

    It used to be the union of ``should_retry_on_rate_limit``, ``should_retry_on_server_error`` and
    ``should_retry_on_timeout``. With it answering ``False``, every decorator that names
    ``retry_if_rate_limit_or_timeout`` makes one attempt and re-raises.
    """
    del exception
    return _THE_RUNTIME_DOES_THE_WAITING


def wait_rate_limit_with_backoff(retry_state) -> float:
    """Zero seconds, always.

    Unreachable through any decorator fed by the predicates above, because ``tenacity`` asks for a
    wait only when it has decided to retry. It is kept, and kept at zero, for the one decorator in
    this tree with a predicate of its own (``gmail``): a ladder we did not switch off must at least
    not be able to sleep inside a read the Runtime is timing.
    """
    del retry_state
    return 0.0


# Pre-built tenacity retry conditions. Same names, same types, same import sites — and none of them
# ever answers True. `retry_if_exception` is kept rather than swapped for `tenacity.retry_never` so
# that the decorators keep the shape they were written with and restoring the ladder is a change to
# the predicates above and to nothing else.
retry_if_rate_limit = retry_if_exception(should_retry_on_rate_limit)
retry_if_server_error = retry_if_exception(should_retry_on_server_error)
retry_if_timeout = retry_if_exception(should_retry_on_timeout)
retry_if_rate_limit_or_timeout = retry_if_exception(should_retry_on_rate_limit_or_timeout)
retry_if_ntlm_auth_or_rate_limit_or_timeout = retry_if_exception(
    should_retry_on_ntlm_auth_or_rate_limit_or_timeout
)

def log_retry_attempt(logger: logging.Logger, service_name: str = "API") -> Callable[..., None]:
    """Create a ``before_sleep`` callback. Never invoked, because nothing here ever sleeps.

    Kept because decorators name it, and because deleting it would make restoring the ladder a
    change to sixty-one files instead of to this one.
    """

    def before_sleep(retry_state) -> None:
        exception = retry_state.outcome.exception()
        attempt = retry_state.attempt_number
        logger.warning(
            f"🔄 {service_name} request failed ({type(exception).__name__}), "
            f"retrying (attempt {attempt}) — this should be unreachable: "
            "retries are neutralised in retry_helpers.py"
        )

    return before_sleep
