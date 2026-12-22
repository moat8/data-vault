"""In-process HTTP client shim for the vendored-extractor smoke test.

The shim exercises the same interface as the worker's HTTP client:

- It inherits from nothing of the vendor's — ``issubclass`` against their
  ``AirweaveHttpClient`` protocol would be ``False`` — so nothing about this
  test depends on the vendor's client implementation existing.
- Every response is a genuine ``httpx.Response``, because Airweave's own
  ``raise_for_status`` calls read ``is_success``, ``status_code``,
  ``headers`` and ``json()`` off it.
"""

from __future__ import annotations

import json
from typing import Any, Callable, Optional

import httpx

from airweave.domains.sources.token_providers.protocol import AuthProviderKind


class RecordedRequest:
    """One call the Source made, for assertions."""

    __slots__ = ("method", "url", "headers", "params", "json_body")

    def __init__(
        self,
        method: str,
        url: str,
        headers: dict,
        params: Optional[dict],
        json_body: Optional[dict],
    ) -> None:
        """Record a single outgoing request."""
        self.method = method
        self.url = url
        self.headers = headers
        self.params = params
        self.json_body = json_body


Responder = Callable[[RecordedRequest], tuple[int, dict]]


class ShimHttpClient:
    """A from-scratch HTTP client satisfying the 12-member surface.

    Never touches the network — every call is answered in-process by a
    ``Responder`` supplied by the test, and the result is wrapped in a real
    ``httpx.Response``.
    """

    def __init__(self, responder: Responder) -> None:
        """Create a shim that answers every request via ``responder``."""
        self._responder = responder
        self.calls: list[RecordedRequest] = []
        self._closed = False
        self.timeout: Any = 30.0

    async def request(self, method: str, url: str, **kwargs: Any) -> httpx.Response:
        """Record the call and answer it via the responder, as a real httpx.Response."""
        rec = RecordedRequest(
            method=method,
            url=url,
            headers=dict(kwargs.get("headers") or {}),
            params=kwargs.get("params"),
            json_body=kwargs.get("json"),
        )
        self.calls.append(rec)
        status, payload = self._responder(rec)
        return httpx.Response(
            status_code=status,
            json=payload,
            request=httpx.Request(method, url),
        )

    async def get(self, url: str, **kwargs: Any) -> httpx.Response:
        """Make a GET request."""
        return await self.request("GET", url, **kwargs)

    async def post(self, url: str, **kwargs: Any) -> httpx.Response:
        """Make a POST request."""
        return await self.request("POST", url, **kwargs)

    async def put(self, url: str, **kwargs: Any) -> httpx.Response:
        """Make a PUT request."""
        return await self.request("PUT", url, **kwargs)

    async def delete(self, url: str, **kwargs: Any) -> httpx.Response:
        """Make a DELETE request."""
        return await self.request("DELETE", url, **kwargs)

    async def patch(self, url: str, **kwargs: Any) -> httpx.Response:
        """Make a PATCH request."""
        return await self.request("PATCH", url, **kwargs)

    async def head(self, url: str, **kwargs: Any) -> httpx.Response:
        """Make a HEAD request."""
        return await self.request("HEAD", url, **kwargs)

    async def options(self, url: str, **kwargs: Any) -> httpx.Response:
        """Make an OPTIONS request."""
        return await self.request("OPTIONS", url, **kwargs)

    def stream(self, method: str, url: str, **kwargs: Any):
        """Not exercised: with files=None a Source must never stream a download."""
        raise AssertionError("ShimHttpClient.stream() must not be reached with files=None")

    async def aclose(self) -> None:
        """Close the client."""
        self._closed = True

    @property
    def is_closed(self) -> bool:
        """Whether the client is closed."""
        return self._closed


class ShimTokenProvider:
    """A from-scratch token provider satisfying ``TokenProviderProtocol``.

    Not ``StaticTokenProvider`` — a separate class with no inheritance from
    the vendor's, to prove the protocol (not a particular implementation) is
    what a Source is written against.
    """

    def __init__(self, token: str) -> None:
        """Create a provider that hands out ``token`` until refreshed."""
        self._token = token
        self.force_refresh_calls = 0

    @property
    def provider_kind(self) -> AuthProviderKind:
        """Report an OAuth-like provider kind so refresh is exercised."""
        return AuthProviderKind.OAUTH

    @property
    def supports_refresh(self) -> bool:
        """Declare refresh support."""
        return True

    async def get_token(self) -> str:
        """Return the current token."""
        return self._token

    async def force_refresh(self) -> str:
        """Refresh and return a new token."""
        self.force_refresh_calls += 1
        self._token = f"{self._token}-refreshed"
        return self._token


def load_fixture(name: str) -> dict:
    """Load a committed JSON fixture from ``vendored_smoke_fixtures/``."""
    from pathlib import Path

    path = Path(__file__).parent / "vendored_smoke_fixtures" / name
    return json.loads(path.read_text())
