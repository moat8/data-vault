"""Protocols and implementations for supplying credentials to Sources."""

from airweave.domains.sources.token_providers.credential import DirectCredentialProvider
from airweave.domains.sources.token_providers.protocol import (
    AuthProviderKind,
    SourceAuthProvider,
    TokenProviderProtocol,
)
from airweave.domains.sources.token_providers.static import StaticTokenProvider

__all__ = [
    "AuthProviderKind",
    "DirectCredentialProvider",
    "SourceAuthProvider",
    "StaticTokenProvider",
    "TokenProviderProtocol",
]
