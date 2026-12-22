"""HTTP client protocol passed to Source classes.

Implementations return httpx.Response objects so Source classes can inspect
the status, headers and content through the standard httpx API.
"""

from __future__ import annotations

from typing import Any, Protocol, runtime_checkable

import httpx


@runtime_checkable
class AirweaveHttpClient(Protocol):
    """Structural surface a Source's injected HTTP client must satisfy."""

    async def request(self, method: str, url: str, **kwargs: Any) -> httpx.Response:
        """Make an HTTP request."""
        ...

    async def get(self, url: str, **kwargs: Any) -> httpx.Response:
        """Make a GET request."""
        ...

    async def post(self, url: str, **kwargs: Any) -> httpx.Response:
        """Make a POST request."""
        ...

    async def put(self, url: str, **kwargs: Any) -> httpx.Response:
        """Make a PUT request."""
        ...

    async def delete(self, url: str, **kwargs: Any) -> httpx.Response:
        """Make a DELETE request."""
        ...

    async def patch(self, url: str, **kwargs: Any) -> httpx.Response:
        """Make a PATCH request."""
        ...

    async def head(self, url: str, **kwargs: Any) -> httpx.Response:
        """Make a HEAD request."""
        ...

    async def options(self, url: str, **kwargs: Any) -> httpx.Response:
        """Make an OPTIONS request."""
        ...

    def stream(self, method: str, url: str, **kwargs: Any) -> Any:
        """Stream a request (returns an async context manager)."""
        ...

    async def aclose(self) -> None:
        """Close the client."""
        ...

    @property
    def is_closed(self) -> bool:
        """Whether the client is closed."""
        ...

    @property
    def timeout(self) -> Any:
        """Get the timeout configuration."""
        ...

    @timeout.setter
    def timeout(self, value: Any) -> None:
        """Set the timeout configuration."""
        ...
