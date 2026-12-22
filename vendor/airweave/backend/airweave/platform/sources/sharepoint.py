"""SharePoint source implementation using Microsoft Graph API.

Reads documents, folders, lists/items and detailed pages in explicitly selected sites.
Directory discovery and Purview endpoints are outside this source's read-only scope.

Reference:
  https://learn.microsoft.com/en-us/graph/sharepoint-concept-overview
  https://learn.microsoft.com/en-us/graph/api/resources/site
  https://learn.microsoft.com/en-us/graph/api/resources/drive
"""

from __future__ import annotations

from typing import AsyncGenerator, Dict, Optional

from tenacity import retry, stop_after_attempt

from airweave.core.logging import ContextualLogger
from airweave.core.shared_models import RateLimitLevel
from airweave.domains.browse_tree.types import NodeSelectionData
from airweave.domains.sources.token_providers.protocol import TokenProviderProtocol
from typing import Any as FileService  # STRIPPED: vendor FileService deleted, see backend/README.md
from airweave.domains.syncs.cursors.cursor import SyncCursor
from airweave.platform.configs.config import SharePointConfig
from airweave.platform.decorators import source
from airweave.platform.entities._base import BaseEntity, Breadcrumb
from airweave.platform.entities.sharepoint import (
    SharePointDriveEntity,
    SharePointDriveItemEntity,
    SharePointListEntity,
    SharePointListItemEntity,
    SharePointPageEntity,
    SharePointSiteEntity,
    _parse_dt,
)
from airweave.platform.http_client.airweave_client import AirweaveHttpClient
from airweave.platform.sources._base import BaseSource
from airweave.platform.sources._readonly_graph import graph_id, graph_values, graph_drive_files
from airweave.platform.sources.http_helpers import raise_for_status
from airweave.platform.sources.retry_helpers import (
    retry_if_rate_limit_or_timeout,
    wait_rate_limit_with_backoff,
)
from airweave.schemas.source_connection import AuthenticationMethod, OAuthType


@source(
    name="SharePoint",
    short_name="sharepoint",
    auth_methods=[
        AuthenticationMethod.OAUTH_BROWSER,
        AuthenticationMethod.OAUTH_TOKEN,
        AuthenticationMethod.AUTH_PROVIDER,
    ],
    oauth_type=OAuthType.WITH_ROTATING_REFRESH,
    auth_config_class=None,
    config_class=SharePointConfig,
    labels=["File Storage", "Collaboration"],
    supports_continuous=False,
    rate_limit_level=RateLimitLevel.ORG,
)
class SharePointSource(BaseSource):
    """SharePoint source connector integrates with the Microsoft Graph API.

    Reads selected sites with complete collection paging and visible subtree failures.
    """

    GRAPH_BASE_URL = "https://graph.microsoft.com/v1.0"

    @classmethod
    async def create(
        cls,
        *,
        auth: TokenProviderProtocol,
        logger: ContextualLogger,
        http_client: AirweaveHttpClient,
        config: SharePointConfig,
    ) -> SharePointSource:
        """Create a new SharePoint source instance."""
        instance = cls(auth=auth, logger=logger, http_client=http_client)
        instance._site_ids = [item.strip() for item in config.site_ids.split(";")]
        return instance

    # ------------------------------------------------------------------
    # HTTP helpers
    # ------------------------------------------------------------------

    @retry(
        stop=stop_after_attempt(5),
        retry=retry_if_rate_limit_or_timeout,
        wait=wait_rate_limit_with_backoff,
        reraise=True,
    )
    async def _get(self, url: str, params: Optional[Dict] = None) -> Dict:
        """Make an authenticated GET request to Microsoft Graph API."""
        token = await self.auth.get_token()
        headers = {"Authorization": f"Bearer {token}", "Accept": "application/json"}
        response = await self.http_client.get(url, headers=headers, params=params)

        if response.status_code == 401 and self.auth.supports_refresh:
            self.logger.warning("Received 401 from Microsoft Graph API — refreshing token")
            new_token = await self.auth.force_refresh()
            headers = {"Authorization": f"Bearer {new_token}", "Accept": "application/json"}
            response = await self.http_client.get(url, headers=headers, params=params)

        raise_for_status(
            response,
            source_short_name=self.short_name,
            token_provider_kind=self.auth.provider_kind,
        )
        return response.json()

    @staticmethod
    def _breadcrumb(entity):
        """Preserve provider IDs for traversal references before worker projection."""
        return Breadcrumb(entity_id=entity.entity_id or entity.id, name=entity.name,
                          entity_type=type(entity).__name__)

    @staticmethod
    def _extract_page_content(page):
        """Keep declared HTML for Runtime's parser, including horizontal and vertical parts."""
        def parts(items):
            if not isinstance(items, list):
                raise ValueError("Malformed SharePoint webparts")
            result = []
            for item in items:
                if not isinstance(item, dict):
                    raise ValueError("Malformed SharePoint webpart")
                html = item.get("innerHtml")
                if html is None:
                    data = item.get("data", {})
                    if not isinstance(data, dict):
                        raise ValueError("Malformed SharePoint webpart data")
                    html = data.get("innerHTML")
                if html is not None:
                    if not isinstance(html, str):
                        raise ValueError("Malformed SharePoint text webpart")
                    result.append(html)
            return result

        canvas = page.get("canvasLayout")
        if canvas is None:
            return "\n\n".join(parts(page.get("webParts", [])))
        if not isinstance(canvas, dict):
            raise ValueError("Malformed SharePoint canvas")
        horizontal = canvas.get("horizontalSections", [])
        if not isinstance(horizontal, list):
            raise ValueError("Malformed SharePoint horizontal sections")
        result = []
        for section in horizontal:
            if not isinstance(section, dict) or not isinstance(section.get("columns"), list):
                raise ValueError("Malformed SharePoint section columns")
            for column in section["columns"]:
                if not isinstance(column, dict):
                    raise ValueError("Malformed SharePoint column")
                result.extend(parts(column.get("webparts", [])))
        vertical = canvas.get("verticalSection")
        if vertical is not None:
            if not isinstance(vertical, dict):
                raise ValueError("Malformed SharePoint vertical section")
            result.extend(parts(vertical.get("webparts", [])))
        return "\n\n".join(result)

    async def _site_content(self, site, files):
        """Read complete site collections and only the selected page's detailed canvas."""
        base = f"{self.GRAPH_BASE_URL}/sites/{graph_id(site.id)}"
        site_breadcrumb = self._breadcrumb(site)
        async for data in graph_values(self, base + "/lists", {"$top": 100}):
            graph_id(data["id"])
            entity = SharePointListEntity.from_api(
                data, site_id=site.id, site_breadcrumb=site_breadcrumb
            )
            yield entity
            list_url = f"{base}/lists/{graph_id(entity.id)}/items"
            async for item in graph_values(self, list_url, {"$top": 100, "$expand": "fields"}):
                graph_id(item["id"])
                yield SharePointListItemEntity.from_api(
                    item, site_id=site.id, list_id=entity.id,
                    site_breadcrumb=site_breadcrumb, list_breadcrumb=self._breadcrumb(entity),
                )
        async for data in graph_values(self, base + "/pages/microsoft.graph.sitePage", {"$top": 100}):
            detail = await self._get(
                f"{base}/pages/{graph_id(data['id'])}/microsoft.graph.sitePage",
                {"$expand": "canvasLayout"},
            )
            if detail.get("id") != data["id"]:
                raise ValueError("SharePoint page identity changed in detail response")
            yield SharePointPageEntity.from_api(
                detail, site_id=site.id, site_breadcrumb=site_breadcrumb,
                content=self._extract_page_content(detail),
            )
        async for data in graph_values(self, base + "/drives", {"$top": 100}):
            graph_id(data["id"])
            drive = SharePointDriveEntity.from_api(data, site_id=site.id, site_name=site.name)
            yield drive
            drive_base = f"{self.GRAPH_BASE_URL}/drives/{graph_id(drive.id)}"
            async for item in graph_drive_files(self, drive_base, top=100, include_folders=True):
                entity = SharePointDriveItemEntity.from_api(
                    item, site_id=site.id, drive_id=drive.id,
                    site_breadcrumb=site_breadcrumb, drive_breadcrumb=self._breadcrumb(drive),
                    download_url=None if "folder" in item else f"{drive_base}/items/{graph_id(item['id'])}/content",
                )
                if entity is None:
                    raise ValueError("Malformed SharePoint file metadata")
                if files and "folder" not in item:
                    await files.download_from_url(
                        entity=entity, client=self.http_client, auth=self.auth, logger=self.logger
                    )
                yield entity

    async def generate_entities(
        self, *, cursor: SyncCursor | None = None, files: FileService | None = None,
        node_selections: list[NodeSelectionData] | None = None,
    ) -> AsyncGenerator[BaseEntity, None]:
        """Read every selected site; permission and shape failures remain visible."""
        for site_id in self._site_ids:
            data = await self._get(f"{self.GRAPH_BASE_URL}/sites/{graph_id(site_id)}")
            if data.get("id") != site_id:
                raise ValueError("SharePoint selected site identity changed")
            site = SharePointSiteEntity(
                breadcrumbs=[], id=data["id"], name=data["displayName"],
                display_name=data["displayName"], site_name=data.get("name"),
                created_at=_parse_dt(data.get("createdDateTime")),
                updated_at=_parse_dt(data.get("lastModifiedDateTime")),
                description=data.get("description"), web_url_override=data.get("webUrl"),
                is_personal_site=data.get("isPersonalSite"), site_collection=data.get("siteCollection"),
            )
            yield site
            async for entity in self._site_content(site, files):
                yield entity

    async def validate(self) -> None:
        """Validate the declared sites without directory discovery."""
        for site_id in self._site_ids:
            await self._get(f"{self.GRAPH_BASE_URL}/sites/{graph_id(site_id)}", {"$select": "id"})
