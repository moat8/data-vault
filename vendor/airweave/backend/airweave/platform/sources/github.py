r"""GitHub source implementation for syncing repositories, directories, and code files."""

from __future__ import annotations

from pathlib import Path
from urllib.parse import quote
from typing import AsyncGenerator, List, Optional


from airweave.core.shared_models import RateLimitLevel
from airweave.domains.sources.exceptions import SourceAuthError
from airweave.domains.syncs.cursors.cursor import SyncCursor
from airweave.platform.configs.auth import GitHubAuthConfig
from airweave.platform.configs.config import GitHubConfig
from airweave.platform.cursors import GitHubCursor
from airweave.platform.decorators import source
from airweave.platform.entities._base import BaseEntity, Breadcrumb
from airweave.platform.entities.github import (
    GitHubCodeFileEntity,
    GitHubDirectoryEntity,
    GitHubPRCommentEntity,
    GitHubPullRequestEntity,
    GitHubRepositoryEntity,
)
from airweave.platform.sources._base import BaseSource
from airweave.platform.sources.http_helpers import raise_for_status
from airweave.platform.utils.file_extensions import (
    get_language_for_extension,
)
from airweave.schemas.source_connection import AuthenticationMethod
from airweave.platform.utils.code_identity import code_identity, immutable_revision


@source(
    name="GitHub",
    short_name="github",
    auth_methods=[AuthenticationMethod.DIRECT, AuthenticationMethod.AUTH_PROVIDER],
    oauth_type=None,
    auth_config_class=GitHubAuthConfig,
    config_class=GitHubConfig,
    labels=["Code"],
    supports_continuous=True,
    supports_temporal_relevance=False,
    cursor_class=GitHubCursor,
    rate_limit_level=RateLimitLevel.ORG,
)
class GitHubSource(BaseSource):
    """GitHub source connector integrates with the GitHub REST API to extract and synchronize data.

    Connects to your GitHub repositories.

    It supports syncing repository metadata, directory structures, and code files with
    configurable filtering options for branches and file types.
    """

    BASE_URL = "https://api.github.com"

    @classmethod
    async def create(cls, *, auth, logger, http_client, config):
        instance = cls(auth=auth, logger=logger, http_client=http_client)
        instance._repo_name = config.repo_name
        instance._branch = config.branch or None
        instance._sync_pull_requests = config.sync_pull_requests
        return instance

    async def _response(self, url, params=None, *, allow_empty=False):
        headers = {"Authorization": f"Bearer {await self.auth.get_token()}", "Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28"}
        response = await self.http_client.get(url, headers=headers, params=params)
        if response.status_code == 401 and self.auth.supports_refresh:
            headers["Authorization"] = f"Bearer {await self.auth.force_refresh()}"
            response = await self.http_client.get(url, headers=headers, params=params)
        if allow_empty and response.status_code == 409 and response.json().get("error", {}).get("code") == "EMPTY_REPOSITORY":
            return response
        raise_for_status(response, source_short_name=self.short_name, token_provider_kind=self.auth.provider_kind)
        return response

    async def _get(self, url, params=None, *, allow_empty=False):
        response = await self._response(url, params, allow_empty=allow_empty)
        if allow_empty and response.status_code == 409:
            return None
        return response.json()

    async def _get_paginated_results(self, url, params=None):
        results = []
        params = {**(params or {}), "per_page": 100}
        for page in range(1, 1001):
            response = await self._response(url, {**params, "page": page})
            batch = response.json()
            if not isinstance(batch, list):
                raise ValueError("GitHub returned a malformed collection")
            results.extend(batch)
            if not batch or 'rel="next"' not in response.headers.get("Link", ""):
                return results
        raise ValueError("GitHub pagination exceeds supported bounds")

    async def _tree_items(self, tree_sha):
        url = f"{self.BASE_URL}/repos/{self._repo_name}/git/trees/{tree_sha}"
        data = await self._get(url, {"recursive": "1"})
        if not data.get("truncated"):
            for item in data["tree"]:
                yield item
            return
        # Recursive trees have a provider cap; nonrecursive traversal preserves large directories.
        pending = [("", tree_sha)]
        seen = set()
        while pending:
            prefix, sha = pending.pop()
            if prefix in seen:
                raise ValueError("GitHub repeated a directory path")
            seen.add(prefix)
            data = await self._get(f"{self.BASE_URL}/repos/{self._repo_name}/git/trees/{sha}")
            if data.get("truncated"):
                raise ValueError("GitHub nonrecursive tree is incomplete")
            for entry in data["tree"]:
                item = {**entry, "path": f"{prefix}/{entry['path']}" if prefix else entry["path"]}
                yield item
                if item["type"] == "tree":
                    pending.append((item["path"], immutable_revision(item["sha"])))

    def _breadcrumbs(self, path, owner, repo, repository_id, repo_breadcrumb):
        breadcrumbs = [repo_breadcrumb]
        parts = path.split("/")
        for index, name in enumerate(parts[:-1], 1):
            directory = "/".join(parts[:index])
            breadcrumbs.append(Breadcrumb(entity_id=code_identity(repository_id, directory), name=name, entity_type="GitHubDirectoryEntity"))
        return breadcrumbs

    async def _process_file(self, repo_name, item_path, item, breadcrumbs, owner, repo, branch, *, files=None):
        path = quote(item_path, safe="/")
        entity = GitHubCodeFileEntity(
            entity_id=code_identity(self._repository_id, item_path), breadcrumbs=breadcrumbs,
            full_path=f"{repo_name}/{item_path}", name=Path(item_path).name, branch=branch,
            url=f"{self.BASE_URL}/repos/{repo_name}/contents/{path}?ref={branch}",
            size=item.get("size"), mime_type="application/octet-stream", file_type="file", local_path=None,
            repo_name=repo, repo_owner=owner, path_in_repo=item_path,
            language=get_language_for_extension(Path(item_path).suffix.lower()), commit_id=branch,
            sha=item["sha"], html_url=f"https://github.com/{repo_name}/blob/{branch}/{path}",
        )
        if files:
            await files.download_from_url(entity=entity, client=self.http_client, auth=self.auth, logger=self.logger)
        yield entity

    async def _process_changed_file(self, repo_name, file_path, owner, repo, branch, repo_breadcrumb, *, item, files=None):
        async for entity in self._process_file(repo_name, file_path, item,
            self._breadcrumbs(file_path, owner, repo, self._repository_id, repo_breadcrumb), owner, repo, branch, files=files):
            yield entity

    async def _get_commit_files(self, repo_name, commit_sha):
        results = []
        for page in range(1, 31):
            response = await self._response(f"{self.BASE_URL}/repos/{repo_name}/commits/{commit_sha}", {"per_page": 100, "page": page})
            batch = response.json().get("files")
            if not isinstance(batch, list):
                raise ValueError("GitHub commit returned malformed changed files")
            results.extend(batch)
            if len(results) >= 3000:
                raise ValueError("GitHub changed-file provider cap prevents complete coverage")
            if 'rel="next"' not in response.headers.get("Link", ""):
                return results
        raise ValueError("GitHub changed-file pagination exceeds supported bounds")

    async def generate_entities(self, *, cursor=None, files=None, node_selections=None):
        repo_data = await self._get(f"{self.BASE_URL}/repos/{self._repo_name}")
        repository = GitHubRepositoryEntity.from_api(repo_data)
        self._repository_id = str(repository.repo_id)
        yield repository
        owner, repo = self._repo_name.split("/")
        root = Breadcrumb(entity_id=self._repository_id, name=repository.name, entity_type="GitHubRepositoryEntity")
        ref = self._branch or repo_data.get("default_branch")
        # A zero-size empty repository has no commits; still retain its metadata.
        if repo_data.get("size") == 0 and not repo_data.get("pushed_at"):
            return
        commit = await self._get(f"{self.BASE_URL}/repos/{self._repo_name}/commits/{quote(ref, safe='')}", allow_empty=True)
        if commit is None:
            return  # Runtime admits only the exact, finite provider empty-repository signal.
        revision = immutable_revision(commit["sha"])
        since = cursor.data.get("last_repository_pushed_at") if cursor else None
        if since:
            processed = set()
            commits = await self._get_paginated_results(f"{self.BASE_URL}/repos/{self._repo_name}/commits", {"sha": revision, "since": since})
            for changed_commit in commits:
                changed_sha = immutable_revision(changed_commit["sha"])
                for item in await self._get_commit_files(self._repo_name, changed_sha):
                    path = item["filename"]
                    if path in processed or item.get("status") == "removed":
                        continue
                    processed.add(path)
                    async for entity in self._process_changed_file(self._repo_name, path, owner, repo, changed_sha, root, item=item, files=files):
                        yield entity
        else:
            tree = immutable_revision(commit["commit"]["tree"]["sha"])
            seen = set()
            async for item in self._tree_items(tree):
                path = item["path"]
                identity = code_identity(self._repository_id, path)
                if path in seen:
                    raise ValueError("GitHub repeated a file path")
                seen.add(path)
                breadcrumbs = self._breadcrumbs(path, owner, repo, self._repository_id, root)
                if item["type"] == "tree":
                    yield GitHubDirectoryEntity(entity_id=identity, breadcrumbs=breadcrumbs, full_path=f"{self._repo_name}/{path}", name=Path(path).name, path=path, repo_name=repo, repo_owner=owner, branch=revision)
                elif item["type"] == "blob" and item.get("mode") in ("100644", "100755"):
                    async for entity in self._process_file(self._repo_name, path, item, breadcrumbs, owner, repo, revision, files=files):
                        yield entity
        if self._sync_pull_requests:
            async for entity in self._fetch_merged_pull_requests(self._repo_name, root):
                yield entity

    async def validate(self):
        await self._get(f"{self.BASE_URL}/user")
        await self._get(f"{self.BASE_URL}/repos/{self._repo_name}")

    async def _fetch_merged_pull_requests(
        self,
        repo_name: str,
        repo_breadcrumb: Breadcrumb,
        since: Optional[str] = None,
        cursor: SyncCursor | None = None,
    ) -> AsyncGenerator[BaseEntity, None]:
        """Fetch merged pull requests and their review comments."""
        owner, repo = repo_name.split("/")
        url = f"{self.BASE_URL}/repos/{repo_name}/pulls"
        params = {"state": "closed", "sort": "updated", "direction": "desc"}

        all_prs = await self._get_paginated_results(url, params)

        latest_updated_at = since or ""

        for pr_data in all_prs:
            if not pr_data.get("merged_at"):
                continue

            pr_updated = pr_data["updated_at"]

            if since and pr_updated <= since:
                continue

            if pr_updated > latest_updated_at:
                latest_updated_at = pr_updated

            pr_number = pr_data["number"]

            pr_breadcrumb = Breadcrumb(
                entity_id=f"{repo_name}#{pr_number}",
                name=f"PR #{pr_number}",
                entity_type=GitHubPullRequestEntity.__name__,
            )

            files_data = await self._get_paginated_results(
                f"{self.BASE_URL}/repos/{repo_name}/pulls/{pr_number}/files",
                {},
            )
            if len(files_data) >= 3000:
                raise ValueError("GitHub pull-request changed-file provider cap prevents complete coverage")
            changed_paths = [f["filename"] for f in files_data if f.get("filename")]

            pr_entity = GitHubPullRequestEntity.from_api(
                pr_data,
                repo_name=repo,
                repo_owner=owner,
                changed_files_list=changed_paths or None,
                breadcrumbs=[repo_breadcrumb],
            )
            yield pr_entity

            async for comment_entity in self._fetch_pr_review_comments(
                repo_name, pr_number, owner, repo, [repo_breadcrumb, pr_breadcrumb]
            ):
                yield comment_entity

        if cursor and latest_updated_at and latest_updated_at != since:
            cursor.update(last_pr_updated_at=latest_updated_at)

    async def _fetch_pr_review_comments(
        self,
        repo_name: str,
        pr_number: int,
        owner: str,
        repo: str,
        breadcrumbs: List[Breadcrumb],
    ) -> AsyncGenerator[BaseEntity, None]:
        """Fetch review comments (inline code comments) for a single PR."""
        url = f"{self.BASE_URL}/repos/{repo_name}/pulls/{pr_number}/comments"
        try:
            comments = await self._get_paginated_results(url)
        except SourceAuthError:
            raise
        except Exception as e:
            self.logger.warning(f"Error fetching review comments for PR #{pr_number}: {e}")
            return

        for comment in comments:
            yield GitHubPRCommentEntity.from_api(
                comment,
                repo_name=repo,
                repo_owner=owner,
                pr_number=pr_number,
                breadcrumbs=breadcrumbs.copy(),
            )
