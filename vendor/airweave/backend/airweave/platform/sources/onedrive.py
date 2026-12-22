"""OneDrive source implementation using Microsoft Graph API.

Retrieves data from a user's OneDrive, including:
 - Drive information (OneDriveDriveEntity objects)
 - DriveItems (OneDriveDriveItemEntity objects) for files and folders

Reads the user's actual default drive; inaccessible drives remain visible failures.

Reference (Microsoft Graph API):
  https://learn.microsoft.com/en-us/graph/api/drive-get?view=graph-rest-1.0
  https://learn.microsoft.com/en-us/graph/api/driveitem-list-children?view=graph-rest-1.0
"""

from typing import AsyncGenerator, Dict, List, Optional

from tenacity import retry, stop_after_attempt

from airweave.core.logging import ContextualLogger
from airweave.core.shared_models import RateLimitLevel
from airweave.domains.browse_tree.types import NodeSelectionData
from airweave.domains.sources.token_providers.protocol import TokenProviderProtocol
from airweave.domains.sources.exceptions import FileSkippedException
from typing import Any as FileService  # STRIPPED: vendor FileService deleted, see backend/README.md
from airweave.domains.syncs.cursors.cursor import SyncCursor
from airweave.platform.configs.config import OneDriveConfig
from airweave.platform.decorators import source
from airweave.platform.entities._base import BaseEntity
from airweave.platform.entities.onedrive import OneDriveDriveEntity, OneDriveDriveItemEntity
from airweave.platform.http_client.airweave_client import AirweaveHttpClient
from airweave.platform.sources._base import BaseSource
from airweave.platform.sources._readonly_graph import graph_id, graph_drive_files, graph_values
from airweave.platform.sources.http_helpers import raise_for_status
from airweave.platform.sources.microsoft_sensitivity_labels import SensitivityLabelFilter
from airweave.platform.sources.retry_helpers import (
    retry_if_rate_limit_or_timeout,
    wait_rate_limit_with_backoff,
)
from airweave.schemas.source_connection import AuthenticationMethod, OAuthType


@source(
    name="OneDrive",
    short_name="onedrive",
    auth_methods=[
        AuthenticationMethod.OAUTH_BROWSER,
        AuthenticationMethod.OAUTH_TOKEN,
        AuthenticationMethod.AUTH_PROVIDER,
    ],
    oauth_type=OAuthType.WITH_REFRESH,
    auth_config_class=None,
    config_class=OneDriveConfig,
    labels=["File Storage"],
    supports_continuous=False,
    rate_limit_level=RateLimitLevel.ORG,
)
class OneDriveSource(BaseSource):
    """OneDrive source connector integrates with the Microsoft Graph API to extract files.

    Supports OneDrive personal and business accounts.

    Reads the actual default drive without substituting virtual app-folder metadata.
    """

    _excluded_sensitivity_label_ids: List[str]
    _skip_encrypted_files: bool
    _skip_unlabeled_files: bool
    _label_filter: Optional[SensitivityLabelFilter]

    @classmethod
    async def create(
        cls,
        *,
        auth: TokenProviderProtocol,
        logger: ContextualLogger,
        http_client: AirweaveHttpClient,
        config: OneDriveConfig,
    ) -> "OneDriveSource":
        """Create a new OneDrive source instance."""
        instance = cls(auth=auth, logger=logger, http_client=http_client)
        instance._excluded_sensitivity_label_ids = list(config.excluded_sensitivity_label_ids)
        instance._skip_encrypted_files = config.skip_encrypted_files
        instance._skip_unlabeled_files = config.skip_unlabeled_files
        instance._label_filter = None
        return instance

    def _get_label_filter(self) -> Optional[SensitivityLabelFilter]:
        """Lazily build a Purview sensitivity-label filter from config."""
        if self._label_filter is not None:
            return self._label_filter
        if not self._excluded_sensitivity_label_ids and not self._skip_unlabeled_files:
            return None
        self._label_filter = SensitivityLabelFilter(
            excluded_label_ids=self._excluded_sensitivity_label_ids,
            skip_encrypted=self._skip_encrypted_files,
            skip_unlabeled=self._skip_unlabeled_files,
            http_client=self.http_client,
            token_provider=self.get_access_token,
            logger=self.logger,
        )
        return self._label_filter

    @retry(
        stop=stop_after_attempt(5),
        retry=retry_if_rate_limit_or_timeout,
        wait=wait_rate_limit_with_backoff,
        reraise=True,
    )
    async def _get(self, url: str, params: Optional[Dict] = None) -> Dict:
        """Make an authenticated GET request to Microsoft Graph API with retry logic."""
        token = await self.auth.get_token()
        headers = {"Authorization": f"Bearer {token}"}
        response = await self.http_client.get(url, headers=headers, params=params)

        if response.status_code == 401 and self.auth.supports_refresh:
            self.logger.warning(
                f"Got 401 Unauthorized from Microsoft Graph API at {url}, refreshing token..."
            )
            new_token = await self.auth.force_refresh()
            headers = {"Authorization": f"Bearer {new_token}"}
            response = await self.http_client.get(url, headers=headers, params=params)

        raise_for_status(
            response,
            source_short_name=self.short_name,
            token_provider_kind=self.auth.provider_kind,
        )
        return response.json()

    async def _get_user_drive(self) -> Dict:
        """Read the actual default drive; permission failures remain visible."""
        return await self._get("https://graph.microsoft.com/v1.0/me/drive")

    async def _generate_drive_entity(self) -> AsyncGenerator[OneDriveDriveEntity, None]:
        """Generate OneDriveDriveEntity for the user's drive(s)."""
        drive_obj = await self._get_user_drive()

        graph_id(drive_obj["id"])

        drive_name = drive_obj.get("name") or drive_obj.get("driveType", "OneDrive")

        yield OneDriveDriveEntity(
            breadcrumbs=[],
            id=drive_obj["id"],
            name=drive_name,
            created_at=drive_obj.get("createdDateTime"),
            updated_at=drive_obj.get("lastModifiedDateTime"),
            drive_type=drive_obj.get("driveType"),
            owner=drive_obj.get("owner"),
            quota=drive_obj.get("quota"),
            web_url_override=drive_obj.get("webUrl"),
        )

    async def _list_drive_items(
        self,
        drive_id: str,
        folder_id: Optional[str] = None,
    ) -> AsyncGenerator[Dict, None]:
        """List items in a drive using pagination.

        Args:
            drive_id: ID of the drive
            folder_id: ID of specific folder, or None for root
        """
        base = f"https://graph.microsoft.com/v1.0/drives/{graph_id(drive_id)}"
        path = f"items/{graph_id(folder_id)}/children" if folder_id is not None else "root/children"
        params = {"$top": 100, "$select": "id,name,size,description,createdDateTime,"
                  "lastModifiedDateTime,file,folder,parentReference,webUrl"}
        async for item in graph_values(self, f"{base}/{path}", params):
            yield item

    def _get_download_url(self, drive_id: str, item_id: str) -> str:
        return (f"https://graph.microsoft.com/v1.0/drives/{graph_id(drive_id)}"
                f"/items/{graph_id(item_id)}/content")

    async def _list_all_drive_items_recursively(self, drive_id: str):
        async for item in graph_drive_files(
            self, f"https://graph.microsoft.com/v1.0/drives/{graph_id(drive_id)}", top=100, include_folders=True
        ):
            yield item

    async def _generate_drive_item_entities(  # noqa: C901
        self,
        drive_id: str,
        drive_name: str,
        files: FileService | None = None,
    ) -> AsyncGenerator[BaseEntity, None]:
        """Generate OneDriveDriveItemEntity objects for files in the drive."""
        label_filter = self._get_label_filter()
        async for item in self._list_all_drive_items_recursively(drive_id):
            if label_filter is not None and await label_filter.should_skip_item(
                drive_id=drive_id, item_id=item["id"], item_name=item.get("name", "")
            ):
                continue
            entity = OneDriveDriveItemEntity.from_api(
                item, drive_name=drive_name, drive_id=drive_id,
                download_url=None if "folder" in item else self._get_download_url(drive_id, item["id"]),
            )
            if entity is None:
                raise ValueError("Malformed OneDrive file metadata")
            if files and "folder" not in item:
                try:
                    await files.download_from_url(
                        entity=entity, client=self.http_client, auth=self.auth, logger=self.logger
                    )
                except FileSkippedException:
                    continue
            yield entity

    async def generate_entities(
        self,
        *,
        cursor: SyncCursor | None = None,
        files: FileService | None = None,
        node_selections: list[NodeSelectionData] | None = None,
    ) -> AsyncGenerator[BaseEntity, None]:
        """Generate all OneDrive entities.

        Yields entities in the following order:
          - OneDriveDriveEntity for the user's drive
          - OneDriveDriveItemEntity for each file in the drive
        """
        drive_entity = None
        async for drive in self._generate_drive_entity():
            yield drive
            drive_entity = drive
            break

        if not drive_entity:
            self.logger.warning("No drive found for user")
            return

        drive_id = drive_entity.id
        drive_name = drive_entity.name or drive_entity.drive_type or "OneDrive"

        self.logger.debug(f"Starting to process files from drive: {drive_id} ({drive_name})")

        async for file_entity in self._generate_drive_item_entities(
            drive_id, drive_name, files=files
        ):
            yield file_entity

    async def validate(self) -> None:
        """Validate OneDrive credentials with drive access fallback."""
        await self._get("https://graph.microsoft.com/v1.0/me/drive")
