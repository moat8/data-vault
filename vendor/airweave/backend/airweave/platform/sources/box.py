"""Box source implementation for syncing folders, files, comments, users, and collaborations."""

from __future__ import annotations

from typing import Any, AsyncGenerator, Dict, List, Optional

from tenacity import retry, stop_after_attempt

from airweave.core.logging import ContextualLogger
from airweave.core.shared_models import RateLimitLevel
from airweave.domains.browse_tree.types import NodeSelectionData
from airweave.domains.sources.token_providers.protocol import TokenProviderProtocol
from typing import Any as FileService  # STRIPPED: vendor FileService deleted, see backend/README.md
from airweave.domains.syncs.cursors.cursor import SyncCursor
from airweave.platform.configs.auth import BoxAuthConfig
from airweave.platform.configs.config import BoxConfig
from airweave.platform.decorators import source
from airweave.platform.entities._base import BaseEntity, Breadcrumb
from airweave.platform.entities.box import (
    BoxCollaborationEntity,
    BoxCommentEntity,
    BoxFileEntity,
    BoxFolderEntity,
    BoxUserEntity,
)
from airweave.platform.http_client.airweave_client import AirweaveHttpClient
from airweave.platform.sources._base import BaseSource
from airweave.platform.sources.http_helpers import raise_for_status
from airweave.platform.sources.retry_helpers import (
    retry_if_rate_limit_or_timeout,
    wait_rate_limit_with_backoff,
)
from airweave.schemas.source_connection import AuthenticationMethod, OAuthType


@source(
    name="Box",
    short_name="box",
    auth_methods=[
        AuthenticationMethod.OAUTH_BROWSER,
        AuthenticationMethod.OAUTH_TOKEN,
        AuthenticationMethod.AUTH_PROVIDER,
    ],
    oauth_type=OAuthType.WITH_REFRESH,
    auth_config_class=BoxAuthConfig,
    config_class=BoxConfig,
    labels=["Storage"],
    supports_continuous=False,
    rate_limit_level=RateLimitLevel.ORG,
)
class BoxSource(BaseSource):
    """Box source connector integrates with the Box API to extract and synchronize data.

    Connects to your Box account and syncs folders, files, comments, users, and collaborations.
    """

    API_BASE = "https://api.box.com/2.0"

    @classmethod
    async def create(
        cls,
        *,
        auth: TokenProviderProtocol,
        logger: ContextualLogger,
        http_client: AirweaveHttpClient,
        config: BoxConfig,
    ) -> BoxSource:
        """Create a new Box source."""
        instance = cls(auth=auth, logger=logger, http_client=http_client)
        instance._folder_id = str(config.folder_id).strip() or "0"
        if not instance._folder_id.isascii() or not instance._folder_id.isdecimal():
            raise ValueError("Malformed Box folder ID")
        instance._seen_folders = set()
        return instance

    @retry(
        stop=stop_after_attempt(5),
        retry=retry_if_rate_limit_or_timeout,
        wait=wait_rate_limit_with_backoff,
        reraise=True,
    )
    async def _get(self, url: str, params: Optional[Dict[str, Any]] = None) -> Dict:
        """Make authenticated GET request to Box API with token refresh support."""
        token = await self.auth.get_token()
        headers = {"Authorization": f"Bearer {token}", "Accept": "application/json"}
        response = await self.http_client.get(url, headers=headers, params=params)

        if response.status_code == 401 and self.auth.supports_refresh:
            new_token = await self.auth.force_refresh()
            headers["Authorization"] = f"Bearer {new_token}"
            response = await self.http_client.get(url, headers=headers, params=params)

        raise_for_status(
            response,
            source_short_name=self.short_name,
            token_provider_kind=self.auth.provider_kind,
        )
        return response.json()

    async def _marker_entries(self, url, params):
        """Exhaust marker collections, including empty pages with a continuation marker."""
        marker = None
        seen = set()
        while True:
            query = dict(params)
            if marker is not None:
                query["marker"] = marker
            page = await self._get(url, query)
            if not isinstance(page.get("entries"), list):
                raise ValueError("Malformed Box collection")
            for entry in page["entries"]:
                if not isinstance(entry, dict):
                    raise ValueError("Malformed Box collection entry")
                yield entry
            marker = page.get("next_marker")
            if marker is None or marker == "":
                break
            if not isinstance(marker, str) or marker in seen:
                raise ValueError("Malformed Box pagination")
            seen.add(marker)

    async def _process_folder_items(
        self,
        folder_id: str,
        folder_breadcrumbs: List[Breadcrumb],
        files: FileService | None = None,
    ) -> AsyncGenerator[BaseEntity, None]:
        """Process all items (files and subfolders) within a folder with pagination."""
        item_fields = (
            "id,name,type,description,size,path_collection,created_at,modified_at,"
            "content_created_at,content_modified_at,created_by,modified_by,owned_by,"
            "parent,item_status,shared_link,tags,has_collaborations,permissions,"
            "etag,sequence_id,sha1,extension,version_number,comment_count,lock"
        )

        async for item in self._marker_entries(
            f"{self.API_BASE}/folders/{folder_id}/items",
            {"fields": item_fields, "limit": 1000, "usemarker": "true"},
        ):
            if item.get("item_status") == "trashed":
                continue
            if item.get("type") == "folder":
                async for entity in self._generate_folder_entities(item["id"], folder_breadcrumbs, files):
                    yield entity
            elif item.get("type") == "file":
                async for entity in self._generate_file_entities(item, folder_breadcrumbs, files):
                    yield entity
            else:
                raise ValueError("Malformed Box folder item type")

    async def _generate_folder_entities(
        self,
        folder_id: str,
        breadcrumbs: List[Breadcrumb],
        files: FileService | None = None,
    ) -> AsyncGenerator[BaseEntity, None]:
        """Generate folder and file entities recursively for a folder."""
        if folder_id in self._seen_folders:
            return
        self._seen_folders.add(folder_id)
        folder_fields = (
            "id,name,description,size,path_collection,created_at,modified_at,"
            "content_created_at,content_modified_at,created_by,modified_by,"
            "owned_by,parent,item_status,shared_link,folder_upload_email,"
            "tags,has_collaborations,permissions,etag,sequence_id"
        )
        folder_data = await self._get(
            f"{self.API_BASE}/folders/{folder_id}",
            params={"fields": folder_fields},
        )

        if not folder_data:
            return

        folder_entity = BoxFolderEntity.from_api(folder_data, breadcrumbs=breadcrumbs)
        yield folder_entity

        folder_breadcrumb = Breadcrumb(
            entity_id=folder_entity.folder_id,
            name=folder_entity.name,
            entity_type="BoxFolderEntity",
        )
        folder_breadcrumbs = [*breadcrumbs, folder_breadcrumb]

        if folder_data["id"] != "0":
            async for collab_entity in self._generate_collaboration_entities(
                folder_data["id"], "folder", folder_data.get("name", ""), folder_breadcrumbs
            ):
                yield collab_entity

        async for entity in self._process_folder_items(folder_id, folder_breadcrumbs, files):
            yield entity

    async def _maybe_download_file(
        self,
        entity: BoxFileEntity,
        files: FileService | None,
        is_box_note: bool,
        can_download: bool,
    ) -> None:
        """Record every file recipe; Runtime checks format and permission before fetch.

        Unsupported and permission-denied files preserve canonical content refusals.
        """
        if files:
            await files.download_from_url(
                entity=entity, client=self.http_client, auth=self.auth, logger=self.logger
            )

    async def _generate_file_entities(
        self,
        file_data: Dict,
        breadcrumbs: List[Breadcrumb],
        files: FileService | None = None,
    ) -> AsyncGenerator[BaseEntity, None]:
        """Generate file entity and related entities (comments, collaborations)."""
        parent = file_data.get("parent") or {}
        parent_folder_id = parent.get("id") if parent else ""
        parent_folder_name = parent.get("name") if parent else ""

        path_collection_data = file_data.get("path_collection") or {}
        path_entries = path_collection_data.get("entries") or []

        file_name = file_data.get("name", "")
        file_extension = file_data.get("extension", "").lower()
        mime_type = file_data.get("mime_type") or "application/octet-stream"
        size = file_data.get("size", 0)

        is_box_note = file_extension == "boxnote"

        if mime_type and "/" in mime_type:
            file_type = mime_type.split("/")[0]
        elif file_extension:
            file_type = file_extension
        else:
            file_type = "file"

        file_entity = BoxFileEntity(
            file_id=file_data["id"],
            breadcrumbs=breadcrumbs,
            name=file_name,
            created_at=file_data.get("created_at"),
            updated_at=file_data.get("modified_at"),
            url=f"{self.API_BASE}/files/{file_data['id']}/content",
            size=size,
            file_type=file_type,
            mime_type=mime_type,
            local_path=None,
            description=file_data.get("description"),
            parent_folder_id=parent_folder_id,
            parent_folder_name=parent_folder_name,
            path_collection=[
                {"id": entry.get("id"), "name": entry.get("name")} for entry in path_entries
            ],
            sha1=file_data.get("sha1"),
            extension=file_data.get("extension"),
            version_number=file_data.get("version_number"),
            comment_count=file_data.get("comment_count"),
            content_created_at=file_data.get("content_created_at"),
            content_modified_at=file_data.get("content_modified_at"),
            created_by=file_data.get("created_by"),
            modified_by=file_data.get("modified_by"),
            owned_by=file_data.get("owned_by"),
            item_status=file_data.get("item_status"),
            shared_link=file_data.get("shared_link"),
            tags=file_data.get("tags", []),
            has_collaborations=file_data.get("has_collaborations"),
            permissions=file_data.get("permissions"),
            lock=file_data.get("lock"),
            permalink_url=f"https://app.box.com/file/{file_data['id']}",
            etag=file_data.get("etag"),
            sequence_id=file_data.get("sequence_id"),
        )

        permissions = file_data.get("permissions") or {}
        can_download = permissions.get("can_download", False)

        await self._maybe_download_file(file_entity, files, is_box_note, can_download)
        yield file_entity

        file_breadcrumb = Breadcrumb(
            entity_id=file_entity.file_id,
            name=file_entity.name,
            entity_type="BoxFileEntity",
        )
        file_breadcrumbs = [*breadcrumbs, file_breadcrumb]

        async for comment_entity in self._generate_comment_entities(
            file_data["id"], file_data.get("name", ""), file_breadcrumbs
        ):
            yield comment_entity

        async for collab_entity in self._generate_collaboration_entities(
            file_data["id"], "file", file_data.get("name", ""), file_breadcrumbs
        ):
            yield collab_entity

    async def _generate_comment_entities(
        self,
        file_id: str,
        file_name: str,
        breadcrumbs: List[Breadcrumb],
    ) -> AsyncGenerator[BaseEntity, None]:
        """Generate comment entities for a file."""
        fields = "id,message,created_by,created_at,modified_at,is_reply_comment,tagged_message"
        offset = 0
        while True:
            if offset > 10000:
                raise ValueError("Box comments exceed the provider offset coverage limit")
            page = await self._get(f"{self.API_BASE}/files/{file_id}/comments",
                                   {"fields": fields, "limit": 1000, "offset": offset})
            entries = page.get("entries")
            total = page.get("total_count")
            if not isinstance(entries, list) or not isinstance(total, int) or total < 0:
                raise ValueError("Malformed Box comments collection")
            for comment in entries:
                yield BoxCommentEntity.from_api(comment, file_id=file_id,
                                               file_name=file_name, breadcrumbs=breadcrumbs)
            offset += len(entries)
            if offset >= total:
                break
            if not entries:
                raise ValueError("Incomplete Box comments pagination")

    async def _generate_collaboration_entities(
        self, item_id: str, item_type: str, item_name: str, breadcrumbs: List[Breadcrumb]
    ) -> AsyncGenerator[BaseEntity, None]:
        fields = ("id,role,accessible_by,item,status,created_at,modified_at,created_by,"
                  "expires_at,is_access_only,invite_email,acknowledged_at")
        async for collab in self._marker_entries(
            f"{self.API_BASE}/{item_type}s/{item_id}/collaborations",
            {"fields": fields, "limit": 1000},
        ):
            yield BoxCollaborationEntity.from_api(
                collab, item_id=item_id, item_type=item_type,
                item_name=item_name, breadcrumbs=breadcrumbs,
            )

    async def generate_entities(
        self,
        *,
        cursor: SyncCursor | None = None,
        files: FileService | None = None,
        node_selections: list[NodeSelectionData] | None = None,
    ) -> AsyncGenerator[BaseEntity, None]:
        """Generate all entities from Box."""
        self.logger.debug("Starting Box sync")

        self._seen_folders = set()
        current_user = await self._get(f"{self.API_BASE}/users/me")
        yield BoxUserEntity.from_api(current_user)

        self.logger.debug(f"Starting folder sync from folder ID: {self._folder_id}")
        async for entity in self._generate_folder_entities(self._folder_id, [], files):
            yield entity

        self.logger.debug("Box sync completed")

    async def validate(self) -> None:
        """Validate credentials by pinging Box's /users/me endpoint."""
        await self._get(f"{self.API_BASE}/users/me")
