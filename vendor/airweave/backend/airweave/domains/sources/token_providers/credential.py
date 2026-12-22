"""Supply a typed credential object to a Source for the duration of a sync."""

from typing import Generic, TypeVar

from airweave.domains.sources.token_providers.protocol import AuthProviderKind, SourceAuthProvider

T = TypeVar("T")


class DirectCredentialProvider(SourceAuthProvider, Generic[T]):
    """Provides typed structured credentials to a source.

    The generic parameter ``T`` is the source's auth config Pydantic model
    (e.g., ``SharePoint2019V2AuthConfig``, ``ShopifyAuthConfig``).

    ``supports_refresh`` is always ``False`` — structured credentials are
    static for the lifetime of a sync.
    """

    def __init__(self, credentials: T, *, source_short_name: str = "") -> None:
        """Initialize with typed credentials."""
        self._credentials = credentials
        self._source_short_name = source_short_name

    @property
    def credentials(self) -> T:
        """The typed credential object."""
        return self._credentials

    @property
    def provider_kind(self) -> AuthProviderKind:
        """Discriminator for this auth provider type."""
        return AuthProviderKind.CREDENTIAL

    @property
    def supports_refresh(self) -> bool:
        """Structured credentials are static — no refresh."""
        return False
