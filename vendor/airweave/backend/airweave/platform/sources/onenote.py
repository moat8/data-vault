"""Microsoft OneNote source implementation.

Retrieves data from Microsoft OneNote, including:
 - User info (authenticated user)
 - Notebooks the user has access to
 - Section groups within notebooks
 - Sections within notebooks/section groups
 - Pages within sections

Reference:
  https://learn.microsoft.com/en-us/graph/api/resources/onenote
  https://learn.microsoft.com/en-us/graph/api/onenote-list-notebooks
  https://learn.microsoft.com/en-us/graph/api/notebook-list-sections
  https://learn.microsoft.com/en-us/graph/api/section-list-pages
"""

from typing import Any, AsyncGenerator, Dict, Optional

from tenacity import retry, stop_after_attempt

from airweave.core.logging import ContextualLogger
from airweave.core.shared_models import RateLimitLevel
from airweave.domains.browse_tree.types import NodeSelectionData
from airweave.domains.sources.token_providers.protocol import TokenProviderProtocol
from typing import Any as FileService  # STRIPPED: vendor FileService deleted, see backend/README.md
from airweave.domains.syncs.cursors.cursor import SyncCursor
from airweave.platform.configs.config import OneNoteConfig
from airweave.platform.decorators import source
from airweave.platform.entities._base import BaseEntity, Breadcrumb
from airweave.platform.entities.onenote import (
    OneNoteNotebookEntity,
    OneNoteSectionGroupEntity,
    OneNotePageFileEntity,
    OneNoteSectionEntity,
)
from airweave.platform.http_client.airweave_client import AirweaveHttpClient
from airweave.platform.sources._base import BaseSource
from airweave.platform.sources._readonly_graph import graph_id, graph_values
from airweave.platform.sources.http_helpers import raise_for_status
from airweave.platform.sources.retry_helpers import (
    retry_if_rate_limit_or_timeout,
    wait_rate_limit_with_backoff,
)
from airweave.schemas.source_connection import AuthenticationMethod, OAuthType


@source(
    name="OneNote",
    short_name="onenote",
    auth_methods=[
        AuthenticationMethod.OAUTH_BROWSER,
        AuthenticationMethod.OAUTH_TOKEN,
        AuthenticationMethod.AUTH_PROVIDER,
    ],
    oauth_type=OAuthType.WITH_ROTATING_REFRESH,
    auth_config_class=None,
    config_class=OneNoteConfig,
    labels=["Productivity", "Note Taking", "Collaboration"],
    supports_continuous=False,
    rate_limit_level=RateLimitLevel.ORG,
)
class OneNoteSource(BaseSource):
    """Microsoft OneNote source connector integrates with the Microsoft Graph API.

    Synchronizes data from Microsoft OneNote including notebooks, sections, and pages.

    It provides comprehensive access to OneNote resources with proper token refresh
    and rate limiting.
    """

    GRAPH_BASE_URL = "https://graph.microsoft.com/v1.0"

    @classmethod
    async def create(
        cls,
        *,
        auth: TokenProviderProtocol,
        logger: ContextualLogger,
        http_client: AirweaveHttpClient,
        config: OneNoteConfig,
    ) -> "OneNoteSource":
        """Create a new Microsoft OneNote source instance."""
        return cls(auth=auth, logger=logger, http_client=http_client)

    # ------------------------------------------------------------------
    # HTTP helpers
    # ------------------------------------------------------------------

    async def _authed_headers(self) -> Dict[str, str]:
        """Build Authorization + Accept headers with a fresh token."""
        token = await self.auth.get_token()
        return {
            "Authorization": f"Bearer {token}",
            "Accept": "application/json",
        }

    async def _refresh_and_get_headers(self) -> Dict[str, str]:
        """Force-refresh the token and return updated headers."""
        new_token = await self.auth.force_refresh()
        return {
            "Authorization": f"Bearer {new_token}",
            "Accept": "application/json",
        }

    @retry(
        stop=stop_after_attempt(5),
        retry=retry_if_rate_limit_or_timeout,
        wait=wait_rate_limit_with_backoff,
        reraise=True,
    )
    async def _get(self, url: str, params: Optional[dict] = None) -> Any:
        """Make an authenticated GET request to Microsoft Graph API.

        Uses OAuth 2.0 with rotating refresh tokens.  On 401, attempts a
        single token refresh before letting ``raise_for_status`` translate
        the response into a ``SourceAuthError``.
        """
        headers = await self._authed_headers()
        response = await self.http_client.get(url, headers=headers, params=params)

        if response.status_code == 401 and self.auth.supports_refresh:
            self.logger.warning("Received 401 from Microsoft Graph — attempting token refresh")
            headers = await self._refresh_and_get_headers()
            response = await self.http_client.get(url, headers=headers, params=params)

        raise_for_status(
            response,
            source_short_name=self.short_name,
            token_provider_kind=self.auth.provider_kind,
        )
        return response.json()

    async def _pages(self, section, notebook_id, breadcrumbs, files):
        """Record page HTML recipes without downloading embedded resources."""
        url = f"{self.GRAPH_BASE_URL}/me/onenote/sections/{graph_id(section.id)}/pages"
        params = {"$top": 50, "$select": "id,title,level,order,createdDateTime,"
                  "lastModifiedDateTime,createdBy,lastModifiedBy,links,userTags"}
        async for data in graph_values(self, url, params):
            graph_id(data["id"])
            if data["id"] in self._seen_pages:
                continue
            self._seen_pages.add(data["id"])
            if data.get("isDeleted") or data.get("deleted"):
                continue
            entity = OneNotePageFileEntity.from_api(
                data, notebook_id=notebook_id, section_id=section.id,
                section_breadcrumbs=breadcrumbs,
            )
            if files:
                await files.download_from_url(
                    entity=entity, client=self.http_client, auth=self.auth, logger=self.logger
                )
            yield entity

    async def _containers(self, notebook, files):
        """Exhaust explicit section and recursive group collections."""
        # Explicit collections cover nested groups; expanded sections are not authoritative pages.
        queue = [("notebooks", notebook.id, notebook.breadcrumbs + [Breadcrumb(
            entity_id=notebook.id, name=notebook.name, entity_type="OneNoteNotebookEntity"
        )], None)]
        seen_groups = self._seen_groups
        seen_sections = self._seen_sections
        while queue:
            container_type, container_id, breadcrumbs, parent_group = queue.pop(0)
            base = f"{self.GRAPH_BASE_URL}/me/onenote/{container_type}/{graph_id(container_id)}"
            async for data in graph_values(self, base + "/sections", {"$top": 100}):
                section_id = data["id"]
                graph_id(section_id)
                if section_id in seen_sections:
                    continue
                seen_sections.add(section_id)
                section = OneNoteSectionEntity.from_api(
                    data, notebook_id=notebook.id, notebook_breadcrumb=breadcrumbs[0]
                )
                section.breadcrumbs = breadcrumbs
                section.parent_section_group_id = parent_group
                yield section
                child_breadcrumbs = breadcrumbs + [Breadcrumb(
                    entity_id=section.id, name=section.name, entity_type="OneNoteSectionEntity"
                )]
                async for page in self._pages(section, notebook.id, child_breadcrumbs, files):
                    yield page
            async for data in graph_values(self, base + "/sectionGroups", {"$top": 100}):
                group_id = data["id"]
                graph_id(group_id)
                if group_id in seen_groups:
                    continue
                seen_groups.add(group_id)
                group = OneNoteSectionGroupEntity.from_api(
                    data, notebook_id=notebook.id, parent_section_group_id=parent_group,
                    breadcrumbs=breadcrumbs,
                )
                yield group
                queue.append(("sectionGroups", group_id, breadcrumbs + [Breadcrumb(
                    entity_id=group.entity_id, name=group.name,
                    entity_type="OneNoteSectionGroupEntity"
                )], group_id))

    async def generate_entities(
        self, *, cursor: SyncCursor | None = None, files: FileService | None = None,
        node_selections: list[NodeSelectionData] | None = None,
    ) -> AsyncGenerator[BaseEntity, None]:
        """Read stable notebook/group/section/page IDs with complete pagination."""
        url = f"{self.GRAPH_BASE_URL}/me/onenote/notebooks"
        params = {"$top": 100, "$select": "id,displayName,isDefault,isShared,userRole,"
                  "createdDateTime,lastModifiedDateTime,createdBy,lastModifiedBy,links,self"}
        seen = set()
        self._seen_groups, self._seen_sections, self._seen_pages = set(), set(), set()
        async for data in graph_values(self, url, params):
            graph_id(data["id"])
            if data["id"] in seen:
                continue
            seen.add(data["id"])
            notebook = OneNoteNotebookEntity.from_api(data)
            yield notebook
            async for entity in self._containers(notebook, files):
                yield entity

    async def validate(self) -> None:
        """Validate credentials by pinging the OneNote notebooks endpoint."""
        await self._get(
            f"{self.GRAPH_BASE_URL}/me/onenote/notebooks",
            params={"$top": "1"},
        )
