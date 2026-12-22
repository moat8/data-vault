"""Bitbucket source implementation for syncing repositories, workspaces, and code files."""

from datetime import datetime
from pathlib import Path
from urllib.parse import quote, urlsplit


from airweave.core.shared_models import RateLimitLevel
from airweave.platform.configs.auth import BitbucketAuthConfig
from airweave.platform.configs.config import BitbucketConfig
from airweave.platform.decorators import source
from airweave.platform.entities._base import Breadcrumb
from airweave.platform.entities.bitbucket import (
    BitbucketCodeFileEntity,
    BitbucketDirectoryEntity,
    BitbucketRepositoryEntity,
    BitbucketWorkspaceEntity,
)
from airweave.platform.sources._base import BaseSource
from airweave.platform.sources.http_helpers import raise_for_status
from airweave.platform.utils.file_extensions import (
    get_language_for_extension,
)
from airweave.schemas.source_connection import AuthenticationMethod
from airweave.platform.utils.code_identity import code_identity, immutable_revision


@source(
    name="Bitbucket",
    short_name="bitbucket",
    auth_methods=[AuthenticationMethod.DIRECT, AuthenticationMethod.AUTH_PROVIDER],
    oauth_type=None,
    auth_config_class=BitbucketAuthConfig,
    config_class=BitbucketConfig,
    labels=["Code"],
    supports_continuous=False,
    supports_temporal_relevance=False,
    rate_limit_level=RateLimitLevel.ORG,
)
class BitbucketSource(BaseSource):
    """Bitbucket source connector integrates with the Bitbucket REST API to extract data.

    Connects to your Bitbucket workspaces and repositories.

    It supports syncing workspaces, repositories, directories,
    and code files with configurable filtering options for branches and file types.
    """

    BASE_URL = "https://api.bitbucket.org/2.0"

    @classmethod
    async def create(cls, *, auth, logger, http_client, config):
        if not config.workspace:
            raise ValueError("Bitbucket workspace is required")
        instance = cls(auth=auth, logger=logger, http_client=http_client)
        instance._workspace = config.workspace
        instance._repo_slug = config.repo_slug or ""
        instance._branch = config.branch or ""
        return instance

    async def _get(self, url, params=None):
        headers = {"Authorization": f"Bearer {await self.auth.get_token()}", "Accept": "application/json"}
        response = await self.http_client.get(url, params=params, headers=headers)
        if response.status_code == 401 and self.auth.supports_refresh:
            headers["Authorization"] = f"Bearer {await self.auth.force_refresh()}"
            response = await self.http_client.get(url, params=params, headers=headers)
        raise_for_status(response, source_short_name=self.short_name, token_provider_kind=self.auth.provider_kind)
        return response.json()

    async def _get_paginated_results(self, url, params=None):
        items = []
        next_url = url
        seen = set()
        initial = urlsplit(url)
        while next_url:
            parsed = urlsplit(next_url)
            if parsed.scheme != "https" or parsed.netloc != "api.bitbucket.org" or parsed.path != initial.path or parsed.fragment or next_url in seen:
                raise ValueError("Bitbucket returned a foreign or repeated next page")
            seen.add(next_url)
            if len(seen) > 1000:
                raise ValueError("Bitbucket pagination exceeds supported bounds")
            data = await self._get(next_url, params if next_url == url else None)
            batch = data.get("values")
            if not isinstance(batch, list):
                raise ValueError("Bitbucket returned a malformed collection")
            items.extend(batch)
            next_url = data.get("next")
            if next_url is not None and not isinstance(next_url, str):
                raise ValueError("Bitbucket returned a malformed next page")
        return items

    async def _process_file(self, workspace_slug, repo_slug, item_path, item, breadcrumbs, branch, files):
        encoded = quote(item_path, safe="/")
        entity = BitbucketCodeFileEntity(
            entity_id=code_identity(self._repository_id, item_path), file_id=f"{workspace_slug}/{repo_slug}/{item_path}",
            file_name=Path(item_path).name, name=Path(item_path).name, branch=branch, breadcrumbs=breadcrumbs.copy(),
            url=f"{self.BASE_URL}/repositories/{workspace_slug}/{repo_slug}/src/{branch}/{encoded}",
            size=item.get("size"), mime_type="application/octet-stream", file_type="file", local_path=None,
            repo_name=repo_slug, repo_owner=workspace_slug, path_in_repo=item_path,
            language=get_language_for_extension(Path(item_path).suffix.lower()), commit_id=branch,
            commit_hash=branch, repo_slug=repo_slug, repo_full_name=f"{workspace_slug}/{repo_slug}", workspace_slug=workspace_slug,
        )
        if files:
            await files.download_from_url(entity=entity, client=self.http_client, auth=self.auth, logger=self.logger)
        yield entity

    async def _traverse_directory(self, workspace, repo, revision, root, files):
        pending = [("", root)]
        seen = set()
        while pending:
            path, breadcrumbs = pending.pop()
            if path in seen:
                raise ValueError("Bitbucket repeated a directory path")
            seen.add(path)
            url = f"{self.BASE_URL}/repositories/{workspace}/{repo}/src/{revision}/{quote(path, safe='/')}"
            for item in await self._get_paginated_results(url, {"format": "meta", "pagelen": 100}):
                item_path = item["path"]
                identity = code_identity(self._repository_id, item_path)
                if item["type"] == "commit_directory":
                    entity = BitbucketDirectoryEntity(entity_id=identity, path_id=f"{workspace}/{repo}/{item_path}", directory_name=Path(item_path).name,
                        breadcrumbs=breadcrumbs, path=item_path, branch=revision, repo_slug=repo, repo_full_name=f"{workspace}/{repo}", workspace_slug=workspace)
                    yield entity
                    crumb = Breadcrumb(entity_id=identity, name=entity.directory_name, entity_type="BitbucketDirectoryEntity")
                    pending.append((item_path, breadcrumbs + [crumb]))
                elif item["type"] == "commit_file":
                    async for entity in self._process_file(workspace, repo, item_path, item, breadcrumbs, revision, files):
                        yield entity

    async def generate_entities(self, *, cursor=None, files=None, node_selections=None):
        workspace = self._workspace
        info = await self._get(f"{self.BASE_URL}/workspaces/{workspace}")
        if info["slug"] != workspace:
            raise ValueError("Bitbucket returned a different workspace")
        entity = BitbucketWorkspaceEntity(uuid=info["uuid"], display_name=info.get("name") or workspace,
            created_on=datetime.fromisoformat(info["created_on"].replace("Z", "+00:00")) if info.get("created_on") else None,
            breadcrumbs=[], slug=workspace, is_private=info.get("is_private", True), html_url=info["links"]["html"]["href"])
        yield entity
        workspace_crumb = Breadcrumb(entity_id=entity.uuid, name=entity.display_name, entity_type="BitbucketWorkspaceEntity")
        if self._repo_slug:
            repos = [await self._get(f"{self.BASE_URL}/repositories/{workspace}/{self._repo_slug}")]
        else:
            repos = await self._get_paginated_results(f"{self.BASE_URL}/repositories/{workspace}", {"pagelen": 100})
        for data in repos:
            repo = data["slug"]
            self._repository_id = data["uuid"]
            repository = BitbucketRepositoryEntity(uuid=data["uuid"], repo_name=data.get("name") or repo,
                created_on=datetime.fromisoformat(data["created_on"].replace("Z", "+00:00")) if data.get("created_on") else None,
                updated_on=datetime.fromisoformat(data["updated_on"].replace("Z", "+00:00")) if data.get("updated_on") else None,
                breadcrumbs=[workspace_crumb], slug=repo, full_name=data["full_name"], description=data.get("description"),
                is_private=data.get("is_private", True), language=data.get("language"), size=data.get("size"),
                mainbranch=(data.get("mainbranch") or {}).get("name"), workspace_slug=workspace, html_url=data["links"]["html"]["href"])
            yield repository
            branch = self._branch or repository.mainbranch
            if not branch:
                continue  # The provider's absent mainbranch explicitly identifies an empty repository.
            target = (data.get("mainbranch") or {}).get("target", {}) if not self._branch else {}
            if not target.get("hash"):
                target = (await self._get(f"{self.BASE_URL}/repositories/{workspace}/{repo}/refs/branches/{quote(branch, safe='')}"))["target"]
            revision = immutable_revision(target["hash"])
            crumb = Breadcrumb(entity_id=repository.uuid, name=repository.repo_name, entity_type="BitbucketRepositoryEntity")
            async for item in self._traverse_directory(workspace, repo, revision, [workspace_crumb, crumb], files):
                yield item

    async def validate(self):
        await self._get(f"{self.BASE_URL}/user")
        await self._get(f"{self.BASE_URL}/workspaces/{self._workspace}")
