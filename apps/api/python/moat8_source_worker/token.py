"""Our own implementation of the vendor's token protocol, satisfied across the channel.

**The worker holds no credential and can renew nothing**. What it
holds is a way to *ask*: their Source-to-token contract is two methods, and both of them are one
frame on the same two descriptors everything else crosses on.

    auth.get_token()      →  {"kind":"token","id":N,"refresh":false}   →  the token to present
    auth.force_refresh()  →  {"kind":"token","id":N,"refresh":true}    →  the Runtime's renewal

The second is the whole point. The vendor's Sources handle a ``401`` themselves — ``linear.py``'s
``_post`` reads ``self.auth.supports_refresh``, calls ``force_refresh()``, rewrites its own
``Authorization`` header and retries the same request — so declaring refresh support is what puts
the Source Runtime's **single-flight renewal**  in the middle of somebody else's
retry, with no connector edited to achieve it.

⚠ **No inheritance from ``StaticTokenProvider``, and no inheritance from their protocol either.**
What a Source is written against is the protocol, and proving that an object of ours satisfies it is
what makes *"no connector is edited"* a property rather than a hope.

⚠ ``isinstance`` against ``TokenProviderProtocol`` works and ``issubclass`` raises, because the
protocol carries non-method members (``provider_kind`` and ``supports_refresh`` are properties).
Anything checking this object must use ``isinstance``.

⚠ **Nothing here is importable back to a secret.** The object below has four members and one field,
and the field is a ``RequestBridge``. There is no client secret to perform an exchange with, no
refresh token to rotate, no store to read and nowhere to write one — asking is the entire capability,
and the answer is a string that dies with the process. ``test/vendored-credential-custody.test.ts``
walks this object from inside the worker and asserts exactly that.

**The fork is imported lazily and only for ``provider_kind``**, so this module is usable by a worker
with no checkout at all — which is what lets the fixture Sources exercise the token path on a machine
that has never heard of Airweave.
"""

from __future__ import annotations

from typing import Any
from contextvars import ContextVar

from .failures import FailureLedger
from .outcomes import NamedFailure
from .request_bridge import RequestBridge

__all__ = ["ChannelTokenProvider"]


class ChannelTokenProvider:
    """A token provider whose token lives on the other side of a pipe."""

    def __init__(self, bridge: RequestBridge, *, failures: FailureLedger) -> None:
        self._bridge = bridge
        # Only nonsecret markers are recorded by the Runtime-signed client. Concurrent tasks
        # must report their own refused request, rather than the last 401 on the whole channel.
        self._refused: ContextVar[str | None] = ContextVar("refused_generation", default=None)
        # ⚠ **The one thing a Source can still answer**. The boundary
        # records every failed answer it hands back, including a `401`; a Source's own refresh
        # branch is the only remaining way one of those gets resolved, so a renewal that the Runtime
        # granted clears the entry it was about. Nothing else here is clearable.
        self._failures = failures

    @property
    def provider_kind(self) -> Any:
        """Their discriminator for how a token was obtained.

        ``OAUTH`` rather than ``STATIC``, and the difference is not cosmetic: ``STATIC`` is their
        word for *a fixed string nobody can renew*, which is precisely what this is not any more.
        Four of their Sources branch on this member and all four refuse only ``CREDENTIAL``; the
        rest pass it into ``SourceAuthError`` so a failure says which kind of auth was in play.

        ⚠ Read as a claim about **us**, not about the provider: what a Source calls its "OAuth
        provider" here is our Runtime's own renewal, whatever kind of credential feeds it. Several
        adopted Sources are authorized by a pasted API key rather than an OAuth grant
        [airweave-all-sources spec — fireflies, document360 and the rest of the nine], and this
        property describes itself slightly generously for every one of them: an API key is never
        renewed, ``supports_refresh`` is ``True`` only because *asking* always crosses the channel,
        and a key the Runtime cannot renew answers ``credentialStale`` at the ask rather than at this
        property. No adopted Source is described any other way — this is the one answer for all of
        them, not a new mechanism per kind.
        """
        from airweave.domains.sources.token_providers.protocol import AuthProviderKind

        return AuthProviderKind.OAUTH

    @property
    def supports_refresh(self) -> bool:
        """**True**, and it is a statement about the Runtime rather than about this process.

        The worker was handed a fixed string
        and had nothing to renew it with, so a Source sent into ``force_refresh`` would have come
        back out with the same dead token, and declaring ``False`` preserved their own
        ``SourceAuthError`` branch instead.

        What changed is not this file's confidence, it is what stands behind it: ``force_refresh()``
        now crosses the channel and reaches ``CredentialVendoredAuthority``, which is the Runtime's
        single-flight renewal over the read's own Credential. The declaration is true because the
        capability exists — and where it does *not* exist for a particular Connection (Linear issues
        no refresh token, so ``isRenewable`` answers ``False``), the Runtime refuses the renewal and
        this raises. It is refused **once, by the side that knows**, rather than promised by a
        constant that cannot know.
        """
        return True

    async def get_token(self) -> str:
        """A valid token to present. Called by every adopted Source before it builds a header."""
        return await self._ask(refresh=False)

    async def force_refresh(self) -> str:
        """What a ``401`` inside a Source reaches: the Runtime's renewal, and the token to retry with."""
        token = await self._ask(refresh=True)
        # Reached only when the Runtime actually renewed — `_ask` raises otherwise — so this says
        # *the dead token the boundary saw has been answered*, and never *a Source tried*.
        self._failures.credential_renewed()
        return token

    async def _ask(self, *, refresh: bool) -> str:
        refused = self._refused.get() if refresh else None
        answer = await self._bridge.exchange("token", {"refresh": refresh, **({"refused": refused} if refused else {})})
        if refresh:
            self._refused.set(None)

        failure = answer.get("failure")
        if failure is not None:
            # ⚠ **One outcome for every way this can fail, and it is deliberately not a menu.** A
            # credential that cannot be renewed without the user, a provider that could not answer
            # the exchange, a read begun with no authority: which of those happened is a question
            # the Runtime already answered on its own side of the pipe, and it owns what the answer
            # means for the Connection [`source-runtime.ts`'s `credentialStale` reaction]. The
            # worker's job is to stop, loudly, with the runtime's own word for *this token is no
            # good and I could not get another*.
            raise NamedFailure("credentialStale", str(failure))

        token = answer.get("token")
        if not isinstance(token, str) or not token:
            raise NamedFailure(
                "credentialStale",
                "the runtime answered a token question with no token, which is neither a token nor a refusal",
            )
        return token
