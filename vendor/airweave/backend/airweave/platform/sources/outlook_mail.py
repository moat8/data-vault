"""Outlook Mail source implementation.

Full read of configured folders, complete message bodies, and file attachments.
All Graph requests use immutable IDs. Binary attachment content stays in Runtime;
the Python source receives only attachment metadata and never initializes delta state.
"""

from datetime import datetime
from typing import Any, AsyncGenerator, Dict, Optional

from tenacity import retry, stop_after_attempt

from airweave.core.logging import ContextualLogger
from airweave.core.shared_models import RateLimitLevel
from airweave.domains.browse_tree.types import NodeSelectionData
from airweave.domains.sources.token_providers.protocol import TokenProviderProtocol
from typing import Any as FileService  # STRIPPED: vendor FileService deleted, see backend/README.md
from airweave.domains.syncs.cursors.cursor import SyncCursor
from airweave.platform.configs.config import OutlookMailConfig
from airweave.platform.decorators import source
from airweave.platform.entities._base import BaseEntity, Breadcrumb
from airweave.platform.entities.outlook_mail import OutlookAttachmentEntity, OutlookMailFolderEntity, OutlookMessageEntity, _parse_dt
from airweave.platform.http_client.airweave_client import AirweaveHttpClient
from airweave.platform.sources._base import BaseSource
from airweave.platform.sources._readonly_graph import graph_id, graph_values
from airweave.platform.sources.http_helpers import raise_for_status
from airweave.platform.sources.retry_helpers import (
    retry_if_rate_limit_or_timeout,
    wait_rate_limit_with_backoff,
)
from airweave.platform.utils.filename_utils import safe_filename
from airweave.schemas.source_connection import AuthenticationMethod, OAuthType


@source(
    name="Outlook Mail",
    short_name="outlook_mail",
    auth_methods=[
        AuthenticationMethod.OAUTH_BROWSER,
        AuthenticationMethod.OAUTH_TOKEN,
        AuthenticationMethod.AUTH_PROVIDER,
    ],
    oauth_type=OAuthType.WITH_REFRESH,
    auth_config_class=None,
    config_class=OutlookMailConfig,
    labels=["Communication", "Email"],
    supports_continuous=False,
    rate_limit_level=RateLimitLevel.ORG,
)
class OutlookMailSource(BaseSource):
    """Outlook Mail source connector integrates with the Microsoft Graph API to extract email data.

    Synchronizes data from Outlook mailboxes.

    It provides comprehensive access to mail folders, messages, and
    attachments with hierarchical folder organization and content processing capabilities.
    """

    GRAPH_BASE_URL = "https://graph.microsoft.com/v1.0"

    @classmethod
    async def create(
        cls,
        *,
        auth: TokenProviderProtocol,
        logger: ContextualLogger,
        http_client: AirweaveHttpClient,
        config: OutlookMailConfig,
    ) -> "OutlookMailSource":
        """Create a new Outlook Mail source instance."""
        instance = cls(auth=auth, logger=logger, http_client=http_client)
        instance.after_date = config.after_date
        instance.included_folders = config.included_folders
        instance.excluded_folders = config.excluded_folders
        return instance

    # ------------------------------------------------------------------
    # HTTP helpers
    # ------------------------------------------------------------------

    async def _authed_headers(self) -> Dict[str, str]:
        """Build Authorization header with a fresh token."""
        token = await self.auth.get_token()
        return {"Authorization": f"Bearer {token}", "Prefer": 'IdType="ImmutableId"'}

    async def _refresh_and_get_headers(self) -> Dict[str, str]:
        """Force-refresh the token and return updated headers."""
        new_token = await self.auth.force_refresh()
        return {"Authorization": f"Bearer {new_token}", "Prefer": 'IdType="ImmutableId"'}

    @retry(
        stop=stop_after_attempt(5),
        retry=retry_if_rate_limit_or_timeout,
        wait=wait_rate_limit_with_backoff,
        reraise=True,
    )
    async def _get(self, url: str, params: Optional[dict] = None) -> dict:
        """Make an authenticated GET request to Microsoft Graph API."""
        self.logger.debug(f"Making authenticated GET request to: {url} with params: {params}")

        headers = await self._authed_headers()
        response = await self.http_client.get(url, headers=headers, params=params)

        if response.status_code == 401 and self.auth.supports_refresh:
            self.logger.warning(
                f"Got 401 Unauthorized from Microsoft Graph API at {url}, refreshing token..."
            )
            headers = await self._refresh_and_get_headers()
            response = await self.http_client.get(url, headers=headers, params=params)

        raise_for_status(
            response,
            source_short_name=self.short_name,
            token_provider_kind=self.auth.provider_kind,
        )
        data = response.json()
        self.logger.debug(f"Received response from {url} - Status: {response.status_code}")
        return data

    def _should_process_folder(self, folder_data: Dict[str, Any]) -> bool:
        """Check if folder should be processed based on configured filters."""
        well_known_name = folder_data.get("wellKnownName", "").lower()
        display_name = folder_data.get("displayName", "").lower()

        if not well_known_name:
            return True

        included_folders = getattr(self, "included_folders", [])
        excluded_folders = getattr(self, "excluded_folders", [])

        if excluded_folders and well_known_name in [f.lower() for f in excluded_folders]:
            self.logger.debug(f"Skipping folder {display_name} - matches excluded folders")
            return False

        if included_folders:
            if well_known_name not in [f.lower() for f in included_folders]:
                self.logger.debug(
                    f"Skipping folder {display_name} - doesn't match included folders"
                )
                return False

        return True

    def _message_matches_date_filter(self, message_data: Dict[str, Any]) -> bool:
        """Check if message matches after_date filter."""
        after_date = getattr(self, "after_date", None)
        if not after_date:
            return True

        received_date_str = message_data.get("receivedDateTime")
        if not received_date_str:
            return True

        try:
            received_date = datetime.fromisoformat(received_date_str.replace("Z", "+00:00"))
            after_dt = datetime.strptime(after_date, "%Y/%m/%d")
            from datetime import timezone

            after_dt = after_dt.replace(tzinfo=timezone.utc)

            if received_date < after_dt:
                self.logger.debug(f"Message {message_data.get('id')} skipped: before after_date")
                return False
        except (ValueError, TypeError):
            raise ValueError("Malformed Outlook received date")

        return True

    async def _attachments(self, message, breadcrumbs, files):
        """Emit metadata-only file attachments and private Runtime download recipes."""
        base = f"{self.GRAPH_BASE_URL}/me/messages/{graph_id(message.id)}/attachments"
        # Default fileAttachment JSON includes base64; this projection excludes its bytes.
        params = {"$top": 100, "$select": "id,name,contentType,size,isInline,lastModifiedDateTime"}
        async for data in graph_values(self, base, params):
            kind = data.get("@odata.type")
            if kind in ("#microsoft.graph.itemAttachment", "#microsoft.graph.referenceAttachment"):
                continue
            if kind != "#microsoft.graph.fileAttachment":
                raise ValueError("Malformed Outlook attachment type")
            attachment_id = data["id"]
            graph_id(attachment_id)
            entity = OutlookAttachmentEntity(
                composite_id=f"{message.id}_attachment_{attachment_id}",
                breadcrumbs=breadcrumbs, name=data["name"],
                url=f"{base}/{graph_id(attachment_id)}/$value",
                mime_type=data.get("contentType") or "application/octet-stream",
                size=data.get("size", 0), file_type="file", message_id=message.id, attachment_id=attachment_id,
                content_type=data.get("contentType"), is_inline=data.get("isInline", False),
                message_web_url=message.web_url,
                updated_at=_parse_dt(data.get("lastModifiedDateTime")),
            )
            if files:
                await files.download_from_url(
                    entity=entity, client=self.http_client, auth=self.auth, logger=self.logger
                )
            yield entity

    async def _messages(self, folder, breadcrumb, files):
        """Emit immutable message IDs and complete declared plain/HTML bodies."""
        url = f"{self.GRAPH_BASE_URL}/me/mailFolders/{graph_id(folder.id)}/messages"
        params = {"$top": 50}
        async for data in graph_values(self, url, params):
            if not self._message_matches_date_filter(data):
                continue
            graph_id(data["id"])
            if "body" not in data:
                data = await self._get(f"{self.GRAPH_BASE_URL}/me/messages/{graph_id(data['id'])}")
            entity = OutlookMessageEntity.from_api(
                data, folder_name=folder.display_name, folder_breadcrumb=breadcrumb
            )
            body = data.get("body")
            if not isinstance(body, dict) or not isinstance(body.get("content"), str):
                raise ValueError("Malformed Outlook message body")
            if files:
                extension = ".txt" if entity.mime_type == "text/plain" else ".html"
                await files.save_bytes(
                    entity=entity, content=body["content"].encode("utf-8", errors="strict"),
                    filename_with_extension=safe_filename(entity.name, extension), logger=self.logger,
                )
            yield entity
            if entity.has_attachments:
                async for attachment in self._attachments(entity, [breadcrumb, Breadcrumb(
                    entity_id=entity.id, name=entity.name, entity_type="OutlookMessageEntity"
                )], files):
                    yield attachment

    async def generate_entities(
        self, *, cursor: SyncCursor | None = None, files: FileService | None = None,
        node_selections: list[NodeSelectionData] | None = None,
    ) -> AsyncGenerator[BaseEntity, None]:
        """Full traversal of configured folders; no delta initialization or cursor state."""
        queue = [(f"{self.GRAPH_BASE_URL}/me/mailFolders", [])]
        seen_folders = set()
        seen_messages = set()
        while queue:
            url, breadcrumbs = queue.pop(0)
            async for data in graph_values(self, url, {"$top": 100}):
                graph_id(data["id"])
                if data["id"] in seen_folders or not self._should_process_folder(data):
                    continue
                seen_folders.add(data["id"])
                folder = OutlookMailFolderEntity(
                    id=data["id"], name=data["displayName"], breadcrumbs=breadcrumbs, display_name=data["displayName"],
                    parent_folder_id=data.get("parentFolderId"),
                    child_folder_count=data.get("childFolderCount", 0),
                    total_item_count=data.get("totalItemCount", 0),
                    unread_item_count=data.get("unreadItemCount", 0),
                    well_known_name=data.get("wellKnownName"),
                )
                yield folder
                breadcrumb = Breadcrumb(entity_id=folder.id, name=folder.name,
                                        entity_type="OutlookMailFolderEntity")
                async for entity in self._messages(folder, breadcrumb, files):
                    if isinstance(entity, OutlookMessageEntity):
                        if entity.id in seen_messages:
                            continue
                        seen_messages.add(entity.id)
                    yield entity
                if folder.child_folder_count:
                    queue.append((f"{self.GRAPH_BASE_URL}/me/mailFolders/{graph_id(folder.id)}"
                                  "/childFolders", breadcrumbs + [breadcrumb]))

    async def validate(self) -> None:
        """Validate read-only folder access with immutable IDs."""
        await self._get(f"{self.GRAPH_BASE_URL}/me/mailFolders", {"$top": 1})
