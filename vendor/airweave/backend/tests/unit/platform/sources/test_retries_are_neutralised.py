"""The retry ladder is off, and one attempt is what a decorated method makes.

This fork's Source classes run under the host runtime, which owns the request budget, the
``Retry-After`` handling and the backoff ladder. ``retry_helpers`` was the only thing in this tree
that also owned them, and it does not any more — see that module's header for why.

⚠ This test guards the *property*, not the file: 59 of this tree's 62 ``@retry`` decorators are fed
from this module, every one of the 62 carries ``reraise=True``, and together those two facts mean
**one call and the original exception**. A restored predicate turns this red before it turns a vendored
read into five requests where the budget allowed one.

⚠⚠ **Three decorators are not fed from this module, and they are named here rather than left to be
discovered.** Two of them (``calcom``, ``document360``) carry no ``retry=`` argument at all, so
tenacity's default applies and they retry on *any* exception with a real ``wait_exponential`` sleep;
the third is ``gmail``'s own predicate. None of the three Sources is used by the worker, so none is
edited — but the last test below fails the moment a fourth appears, or the moment one of these three
is adopted without being dealt with.

⚠⚠ **And a hand-rolled ladder is invisible to this census, because it has no decorator to count.**
``sharepoint_online/client.py``'s ``_sp_get_with_retry`` is a plain ``for attempt in range(...)``
loop with ``asyncio.sleep(retry_after)`` in it, and nothing here or in ``retry_helpers`` can switch
it off. It is named rather than dealt with: ``sharepoint_online`` cannot take the vendored path at
all — its app-only mode holds its own client secret and key below the client boundary — so it is outside the worker path. A grep for ``asyncio.sleep`` under
``platform/sources/`` is what would find another.

⚠ The census matches ``retry=`` **by name**, and the two names it accepts are asserted to be real
attributes of ``retry_helpers`` — so renaming an export turns this red rather than letting the
census silently match a string nothing answers to any more.
"""

import glob
import os
import re

import httpx
import pytest
from tenacity import retry, stop_after_attempt

from airweave.domains.sources.exceptions import SourceRateLimitError, SourceServerError
from airweave.platform.sources import retry_helpers as retry_helpers_module
from airweave.platform.sources.retry_helpers import (
    retry_if_rate_limit_or_timeout,
    should_retry_on_ntlm_auth,
    should_retry_on_ntlm_auth_or_rate_limit_or_timeout,
    should_retry_on_rate_limit,
    should_retry_on_rate_limit_or_timeout,
    should_retry_on_server_error,
    should_retry_on_timeout,
    wait_rate_limit_with_backoff,
)


def _a_429() -> httpx.HTTPStatusError:
    request = httpx.Request("GET", "https://provider.invalid/x")
    response = httpx.Response(429, headers={"Retry-After": "30"}, request=request)
    return httpx.HTTPStatusError("429", request=request, response=response)


EVERY_EXCEPTION_THE_LADDER_USED_TO_ANSWER = [
    SourceRateLimitError(retry_after=30.0, source_short_name="x"),
    SourceServerError("boom", source_short_name="x", status_code=503),
    _a_429(),
    httpx.ReadTimeout("slow"),
    httpx.ConnectTimeout("slow"),
    httpx.ConnectError("refused"),
]


@pytest.mark.parametrize("exception", EVERY_EXCEPTION_THE_LADDER_USED_TO_ANSWER)
def test_no_predicate_asks_for_a_retry(exception):
    """Every predicate in the module answers False for everything it used to answer True for."""
    assert should_retry_on_rate_limit(exception) is False
    assert should_retry_on_server_error(exception) is False
    assert should_retry_on_timeout(exception) is False
    assert should_retry_on_ntlm_auth(exception) is False
    assert should_retry_on_ntlm_auth_or_rate_limit_or_timeout(exception) is False
    assert should_retry_on_rate_limit_or_timeout(exception) is False


def test_nothing_waits():
    """And nothing sleeps, for the one decorator in this tree with a predicate of its own."""
    assert wait_rate_limit_with_backoff(None) == 0.0


@pytest.mark.asyncio
async def test_a_decorated_method_calls_once_and_reraises_the_original():
    """The shape every Source's HTTP method has, and what it now does.

    Five attempts were the setting; one call is the behaviour, and what comes out is the exception
    the first attempt raised rather than a ``RetryError`` wrapping it — which lets the
    worker translate it into an outcome.
    """
    calls = []

    @retry(
        stop=stop_after_attempt(5),
        retry=retry_if_rate_limit_or_timeout,
        wait=wait_rate_limit_with_backoff,
        reraise=True,
    )
    async def _get():
        calls.append(1)
        raise SourceRateLimitError(retry_after=30.0, source_short_name="x")

    with pytest.raises(SourceRateLimitError):
        await _get()

    assert len(calls) == 1


# ── the decorators themselves, read off the tree ───────────────────────────────────────────────────

#: Anchored on the package rather than on the working directory, so this reads the same tree
#: whatever `pytest` was invoked from — a census that silently found nothing would pass.
_SOURCE_TREE = os.path.join(os.path.dirname(retry_helpers_module.__file__), "**", "*.py")
_TREE_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(retry_helpers_module.__file__))))

#: The three ``@retry`` sites this module cannot switch off, as ``(file, retry= argument)``. A
#: decorator with no ``retry=`` gets tenacity's default, which retries on **any** exception.
_NOT_FED_FROM_HERE = {
    ("airweave/platform/sources/calcom.py", None),
    ("airweave/platform/sources/document360.py", None),
    ("airweave/platform/sources/gmail.py", "_should_retry_gmail_request"),
}


def _retry_sites():
    """Every ``@retry(...)`` in the Source tree, with its ``retry=`` argument and its ``reraise``."""
    for path in sorted(glob.glob(_SOURCE_TREE, recursive=True)):
        source = open(path).read()
        for match in re.finditer(r"@retry\(", source):
            index, depth = match.end(), 1
            while depth:
                depth += {"(": 1, ")": -1}.get(source[index], 0)
                index += 1
            args = source[match.end() : index - 1]
            named = re.search(r"retry\s*=\s*([A-Za-z_][\w.]*)", args)
            yield os.path.relpath(path, _TREE_ROOT), (named.group(1) if named else None), "reraise=True" in args


def test_every_decorator_reraises_the_original_exception():
    """Without ``reraise=True`` tenacity raises ``RetryError``, which hides what actually failed.

    The worker translates the vendor's own exception types into the Source Runtime's outcome
    vocabulary; a ``RetryError`` wrapping a ``SourceRateLimitError`` is a throttle filed as *we do
    not understand this*.
    """
    sites = list(_retry_sites())
    assert len(sites) > 50
    assert [path for path, _, reraise in sites if not reraise] == []


#: The two ``retry=`` arguments this module supplies. Asserted below to be real attributes of it.
_FED_FROM_HERE = ("retry_if_rate_limit_or_timeout", "retry_if_ntlm_auth_or_rate_limit_or_timeout")


def test_only_three_decorators_are_outside_this_module():
    """And they are named, so a fourth is visible rather than silently retrying inside the worker."""
    # A name the census accepts that this module does not export is a census matching nothing.
    for name in _FED_FROM_HERE:
        assert hasattr(retry_helpers_module, name), name

    outside = {(path, named) for path, named, _ in _retry_sites() if named not in _FED_FROM_HERE}
    assert outside == _NOT_FED_FROM_HERE
