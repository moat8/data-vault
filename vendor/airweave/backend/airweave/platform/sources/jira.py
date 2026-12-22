"""Jira source implementation.

Connector that retrieves Projects and Issues from every Jira Cloud site a grant
covers. The description includes every comment and six additional fields.

References:
    Jira REST API: https://developer.atlassian.com/cloud/jira/platform/rest/v3/intro/
    Zephyr Scale API: https://support.smartbear.com/zephyr-scale-cloud/api-docs/
"""

from __future__ import annotations

from typing import Any, AsyncGenerator, Dict, Optional

from tenacity import retry, stop_after_attempt

from airweave.core.logging import ContextualLogger
from airweave.core.shared_models import RateLimitLevel
from airweave.domains.browse_tree.types import NodeSelectionData
from airweave.domains.sources.exceptions import SourceAuthError
from airweave.domains.sources.token_providers.protocol import TokenProviderProtocol
from typing import Any as FileService  # STRIPPED: vendor FileService deleted, see backend/README.md
from airweave.domains.syncs.cursors.cursor import SyncCursor
from airweave.platform.configs.auth import JiraAuthConfig
from airweave.platform.configs.config import JiraConfig
from airweave.platform.decorators import source
from airweave.platform.entities._base import BaseEntity, Breadcrumb
from airweave.platform.entities.jira import (
    JiraIssueEntity,
    JiraProjectEntity,
    ZephyrTestCaseEntity,
    ZephyrTestCycleEntity,
    ZephyrTestPlanEntity,
)
from airweave.platform.http_client.airweave_client import AirweaveHttpClient
from airweave.platform.sources._base import BaseSource
from airweave.platform.sources.http_helpers import raise_for_status
from airweave.platform.sources.retry_helpers import (
    retry_if_rate_limit_or_timeout,
    wait_rate_limit_with_backoff,
)
from airweave.schemas.source_connection import AuthenticationMethod, OAuthType

ATLASSIAN_ACCESSIBLE_RESOURCES_URL = "https://api.atlassian.com/oauth/token/accessible-resources"
ZEPHYR_SCALE_BASE_URL = "https://api.zephyrscale.smartbear.com/v2"
ISSUE_FIELDS = [
    "summary",
    "description",
    "status",
    "issuetype",
    "created",
    "updated",
    "assignee",
    "reporter",
    "priority",
    "labels",
    "components",
    "resolution",
]
_ADF_LINES = ("paragraph", "heading", "blockquote", "listItem", "codeBlock")


def _adf_to_text(value: Any) -> str:  # noqa: C901
    """ADF to plain text, one line per paragraph, heading, quote, list item or code block."""
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    parts: list[str] = []

    def walk(node: Any) -> None:
        if isinstance(node, dict):
            node_type = node.get("type")
            if node_type == "text":
                parts.append(node.get("text", ""))
            elif node_type == "emoji":
                parts.append((node.get("attrs") or {}).get("text", ""))
            elif node_type in _ADF_LINES and parts and parts[-1] != "\n":
                parts.append("\n")
            for child in node.get("content") or []:
                walk(child)
            if node_type in _ADF_LINES:
                parts.append("\n")
        elif isinstance(node, list):
            for child in node:
                walk(child)
        else:
            parts.append(str(node))

    walk(value)
    return "\n".join(line.strip() for line in "".join(parts).splitlines() if line.strip())


def _display(value: Any, *keys: str) -> str:
    """The first of ``keys`` a Jira object has; a string passes through."""
    if not value:
        return ""
    if isinstance(value, str):
        return value
    return next((value[key] for key in keys if value.get(key)), "")


_USER_KEYS = ("displayName", "emailAddress", "accountId")
_NAMED_KEYS = ("name", "value", "key", "id")


@source(
    name="Jira",
    short_name="jira",
    auth_methods=[
        AuthenticationMethod.OAUTH_BROWSER,
        AuthenticationMethod.OAUTH_TOKEN,
        AuthenticationMethod.AUTH_PROVIDER,
    ],
    oauth_type=OAuthType.WITH_ROTATING_REFRESH,
    auth_config_class=JiraAuthConfig,
    config_class=JiraConfig,
    labels=["Project Management", "Issue Tracking", "Test Management"],
    supports_continuous=False,
    rate_limit_level=RateLimitLevel.ORG,
)
class JiraSource(BaseSource):
    """Jira source connector integrates with the Jira REST API to extract project management data.

    Connects to every Jira Cloud site the grant covers. The Zephyr Scale methods
    (test cases, test cycles, test plans) are kept but not called by the read.

    It provides comprehensive access to projects, issues, and their
    relationships for agile development and issue tracking workflows.
    """

    @classmethod
    async def create(
        cls,
        *,
        auth: TokenProviderProtocol,
        logger: ContextualLogger,
        http_client: AirweaveHttpClient,
        config: JiraConfig,
    ) -> JiraSource:
        """Create a new Jira source instance."""
        instance = cls(auth=auth, logger=logger, http_client=http_client)
        instance.site_url: Optional[str] = None
        instance._project_keys: list[str] = config.project_keys if config else []
        instance.zephyr_api_token: Optional[str] = config.zephyr_scale_api_token if config else None
        return instance

    # ------------------------------------------------------------------
    # HTTP helpers
    # ------------------------------------------------------------------

    async def _authed_headers(self) -> Dict[str, str]:
        """Build Authorization + Accept + CSRF headers with a fresh token."""
        token = await self.auth.get_token()
        return {
            "Authorization": f"Bearer {token}",
            "Accept": "application/json",
            "X-Atlassian-Token": "no-check",
        }

    async def _refresh_and_get_headers(self) -> Dict[str, str]:
        """Force-refresh the token and return updated headers."""
        new_token = await self.auth.force_refresh()
        return {
            "Authorization": f"Bearer {new_token}",
            "Accept": "application/json",
            "X-Atlassian-Token": "no-check",
        }

    async def _get_accessible_resources(self) -> list[dict]:
        """Get the list of accessible Atlassian resources for this token."""
        self.logger.debug("Retrieving accessible Atlassian resources")
        resources = await self._get(ATLASSIAN_ACCESSIBLE_RESOURCES_URL)
        self.logger.debug(f"Found {len(resources)} accessible Atlassian resources")
        return resources

    @retry(
        stop=stop_after_attempt(5),
        retry=retry_if_rate_limit_or_timeout,
        wait=wait_rate_limit_with_backoff,
        reraise=True,
    )
    async def _get(self, url: str) -> Any:
        """Make an authenticated GET request to the Jira REST API.

        Uses OAuth 2.0 with rotating refresh tokens.  On 401, attempts a
        single token refresh before letting ``raise_for_status`` translate
        the response into a ``SourceAuthError``.
        """
        headers = await self._authed_headers()
        response = await self.http_client.get(url, headers=headers)

        if response.status_code == 401 and self.auth.supports_refresh:
            self.logger.warning("Received 401 from Jira — attempting token refresh")
            headers = await self._refresh_and_get_headers()
            response = await self.http_client.get(url, headers=headers)

        raise_for_status(
            response,
            source_short_name=self.short_name,
            token_provider_kind=self.auth.provider_kind,
        )
        return response.json()

    @retry(
        stop=stop_after_attempt(5),
        retry=retry_if_rate_limit_or_timeout,
        wait=wait_rate_limit_with_backoff,
        reraise=True,
    )
    async def _post(self, url: str, json_data: Dict[str, Any]) -> Any:
        """Make an authenticated POST request to the Jira REST API."""
        headers = await self._authed_headers()
        headers["Content-Type"] = "application/json"

        response = await self.http_client.post(url, headers=headers, json=json_data)

        if response.status_code == 401 and self.auth.supports_refresh:
            self.logger.warning("Received 401 from Jira POST — attempting token refresh")
            headers = await self._refresh_and_get_headers()
            headers["Content-Type"] = "application/json"
            response = await self.http_client.post(url, headers=headers, json=json_data)

        raise_for_status(
            response,
            source_short_name=self.short_name,
            token_provider_kind=self.auth.provider_kind,
        )
        return response.json()

    @retry(
        stop=stop_after_attempt(5),
        retry=retry_if_rate_limit_or_timeout,
        wait=wait_rate_limit_with_backoff,
        reraise=True,
    )
    async def _get_zephyr(self, url: str) -> Any:
        """Make an authenticated GET request to the Zephyr Scale API.

        Zephyr Scale uses a separate API token, not the Jira OAuth token.
        """
        if not self.zephyr_api_token:
            raise ValueError("Zephyr Scale API token not configured")

        headers = {
            "Authorization": f"Bearer {self.zephyr_api_token}",
            "Accept": "application/json",
        }

        response = await self.http_client.get(url, headers=headers)

        raise_for_status(
            response,
            source_short_name=self.short_name,
            token_provider_kind="zephyr_api_key",
        )
        return response.json()

    # ------------------------------------------------------------------
    # Entity generators
    # ------------------------------------------------------------------

    def _build_project_url(self, project_key: str) -> Optional[str]:
        if not self.site_url:
            return None
        return f"{self.site_url}/projects/{project_key}"

    async def _list_projects(self, project_keys: list[str]) -> AsyncGenerator[dict, None]:
        """Every project of the current site, filtered by ``project_keys`` when set."""
        key_filter = {str(key).upper() for key in project_keys if key and str(key) != "*"}
        start_at = 0
        max_results = 50
        while True:
            data = await self._get(
                f"{self.base_url}/rest/api/3/project/search"
                f"?startAt={start_at}&maxResults={max_results}"
            )
            for project in data.get("values") or []:
                if key_filter and str(project.get("key", "")).upper() not in key_filter:
                    continue
                yield project
            if data.get("isLast", True):
                return
            start_at = data.get("startAt", start_at) + max_results

    async def _comment_lines(self, issue_key: str) -> list[str]:
        """An issue's comments as a ``## Comments`` section, every page of 100, oldest first.

        A page that fails ends the section with what was read: our
        side's failure ledger has already seen the answer and decides what it costs the read.
        """
        lines: list[str] = []
        start_at = 0
        max_results = 100
        while True:
            try:
                data = await self._get(
                    f"{self.base_url}/rest/api/3/issue/{issue_key}/comment"
                    f"?startAt={start_at}&maxResults={max_results}&orderBy=created"
                )
            except Exception as exc:
                self.logger.warning(f"Could not fetch Jira comments for {issue_key}: {exc}")
                break
            for comment in data.get("comments") or []:
                author = _display(comment.get("author"), *_USER_KEYS) or "Unknown"
                created = comment.get("created") or ""
                lines += [
                    f"### {author}, {created}" if created else f"### {author}",
                    "",
                    _adf_to_text(comment.get("body")) or "_No text_",
                    "",
                ]
            total = data.get("total")
            start_at = data.get("startAt", start_at) + data.get("maxResults", max_results)
            if total is None or start_at >= total:
                break
        return ["## Comments", "", *lines] if lines else []

    async def _fold_description(self, issue_data: dict) -> None:
        """Fold people, priority, resolution, labels, components and comments into the description.

        The text, then a ``- **Label:** value`` list, then ``## Comments``, as Markdown in
        one string: the entity has no fields for them, and ``from_api`` passes a string through.
        """
        fields = issue_data.setdefault("fields", {})
        details = [
            f"- **{label}:** {value}"
            for label, value in (
                ("Assignee", _display(fields.get("assignee"), *_USER_KEYS)),
                ("Reporter", _display(fields.get("reporter"), *_USER_KEYS)),
                ("Priority", _display(fields.get("priority"), *_NAMED_KEYS)),
                ("Resolution", _display(fields.get("resolution"), *_NAMED_KEYS)),
                ("Labels", ", ".join(fields.get("labels") or [])),
                (
                    "Components",
                    ", ".join(_display(c, *_NAMED_KEYS) for c in fields.get("components") or []),
                ),
            )
            if value
        ]
        comments = await self._comment_lines(issue_data.get("key"))
        text = _adf_to_text(fields.get("description"))
        sections = (text, "\n".join(details), "\n".join(comments))
        fields["description"] = "\n\n".join(section for section in sections if section)

    async def _generate_issue_entities(
        self, cloud_id: str, project: JiraProjectEntity
    ) -> AsyncGenerator[JiraIssueEntity, None]:
        """Every issue of a project, by its id, 50 per page, twelve fields each.

        The loop ends only on ``isLast: true`` or an empty page. A page with issues and
        neither ``isLast`` nor ``nextPageToken`` raises: taking it for the last page is
        how a read silently lost issues on stage.
        """
        project_breadcrumb = Breadcrumb(
            entity_id=project.entity_id,
            name=project.project_name,
            entity_type=JiraProjectEntity.__name__,
        )
        next_page_token = None
        while True:
            search_body: Dict[str, Any] = {
                "jql": f'project = "{project.project_id}"',
                "maxResults": 50,
                "fields": ISSUE_FIELDS,
            }
            if next_page_token:
                search_body["nextPageToken"] = next_page_token
            data = await self._post(f"{self.base_url}/rest/api/3/search/jql", search_body)

            issues = data.get("issues") or []
            for issue_data in issues:
                await self._fold_description(issue_data)
                issue = JiraIssueEntity.from_api(
                    issue_data,
                    project_breadcrumb=project_breadcrumb,
                    project_key=project.project_key,
                    site_url=self.site_url,
                )
                issue.entity_id = f"{cloud_id}:{issue.issue_id}"
                yield issue

            if data.get("isLast") is True or not issues:
                return
            next_page_token = data.get("nextPageToken")
            if not next_page_token:
                raise ValueError(
                    f"Jira search for project {project.project_key} ({cloud_id}) returned "
                    "a page with issues but neither isLast nor nextPageToken"
                )

    # ------------------------------------------------------------------
    # Zephyr Scale integration
    # ------------------------------------------------------------------

    def _is_zephyr_enabled(self) -> bool:
        """Check if Zephyr Scale integration is enabled and configured."""
        return bool(self.zephyr_api_token)

    async def _generate_zephyr_test_case_entities(
        self, project: JiraProjectEntity
    ) -> AsyncGenerator[ZephyrTestCaseEntity, None]:
        """Generate ZephyrTestCaseEntity objects for a project."""
        project_key = project.project_key
        project_breadcrumb = Breadcrumb(
            entity_id=project.project_id,
            name=project.project_name,
            entity_type=JiraProjectEntity.__name__,
        )
        self.logger.info(f"Fetching Zephyr Scale test cases for project: {project_key}")

        max_results = 100
        start_at = 0
        total_fetched = 0

        while True:
            url = (
                f"{ZEPHYR_SCALE_BASE_URL}/testcases"
                f"?projectKey={project_key}&maxResults={max_results}&startAt={start_at}"
            )

            try:
                data = await self._get_zephyr(url)
            except SourceAuthError:
                raise
            except Exception as e:
                if hasattr(e, "status_code") and e.status_code == 404:
                    self.logger.warning(
                        f"Zephyr Scale not found for project {project_key} - "
                        "may not have Zephyr Scale enabled"
                    )
                    return
                raise

            values = data.get("values", [])
            self.logger.info(f"Retrieved {len(values)} test cases for project {project_key}")

            for test_case_data in values:
                total_fetched += 1
                yield ZephyrTestCaseEntity.from_api(
                    test_case_data,
                    project_breadcrumb=project_breadcrumb,
                    project_key=project_key,
                    site_url=self.site_url,
                )

            if data.get("isLast", True) or not values:
                self.logger.info(
                    f"Completed fetching {total_fetched} test cases for project {project_key}"
                )
                break

            start_at += max_results

    async def _generate_zephyr_test_cycle_entities(
        self, project: JiraProjectEntity
    ) -> AsyncGenerator[ZephyrTestCycleEntity, None]:
        """Generate ZephyrTestCycleEntity objects for a project."""
        project_key = project.project_key
        project_breadcrumb = Breadcrumb(
            entity_id=project.project_id,
            name=project.project_name,
            entity_type=JiraProjectEntity.__name__,
        )
        self.logger.info(f"Fetching Zephyr Scale test cycles for project: {project_key}")

        max_results = 100
        start_at = 0
        total_fetched = 0

        while True:
            url = (
                f"{ZEPHYR_SCALE_BASE_URL}/testcycles"
                f"?projectKey={project_key}&maxResults={max_results}&startAt={start_at}"
            )

            try:
                data = await self._get_zephyr(url)
            except SourceAuthError:
                raise
            except Exception as e:
                if hasattr(e, "status_code") and e.status_code == 404:
                    self.logger.warning(
                        f"Zephyr Scale test cycles not found for project {project_key}"
                    )
                    return
                raise

            values = data.get("values", [])
            self.logger.info(f"Retrieved {len(values)} test cycles for project {project_key}")

            for test_cycle_data in values:
                total_fetched += 1
                yield ZephyrTestCycleEntity.from_api(
                    test_cycle_data,
                    project_breadcrumb=project_breadcrumb,
                    project_key=project_key,
                    site_url=self.site_url,
                )

            if data.get("isLast", True) or not values:
                self.logger.info(
                    f"Completed fetching {total_fetched} test cycles for project {project_key}"
                )
                break

            start_at += max_results

    async def _generate_zephyr_test_plan_entities(
        self, project: JiraProjectEntity
    ) -> AsyncGenerator[ZephyrTestPlanEntity, None]:
        """Generate ZephyrTestPlanEntity objects for a project."""
        project_key = project.project_key
        project_breadcrumb = Breadcrumb(
            entity_id=project.project_id,
            name=project.project_name,
            entity_type=JiraProjectEntity.__name__,
        )
        self.logger.info(f"Fetching Zephyr Scale test plans for project: {project_key}")

        max_results = 100
        start_at = 0
        total_fetched = 0

        while True:
            url = (
                f"{ZEPHYR_SCALE_BASE_URL}/testplans"
                f"?projectKey={project_key}&maxResults={max_results}&startAt={start_at}"
            )

            try:
                data = await self._get_zephyr(url)
            except SourceAuthError:
                raise
            except Exception as e:
                if hasattr(e, "status_code") and e.status_code == 404:
                    self.logger.warning(
                        f"Zephyr Scale test plans not found for project {project_key}"
                    )
                    return
                raise

            values = data.get("values", [])
            self.logger.info(f"Retrieved {len(values)} test plans for project {project_key}")

            for test_plan_data in values:
                total_fetched += 1
                yield ZephyrTestPlanEntity.from_api(
                    test_plan_data,
                    project_breadcrumb=project_breadcrumb,
                    project_key=project_key,
                    site_url=self.site_url,
                )

            if data.get("isLast", True) or not values:
                self.logger.info(
                    f"Completed fetching {total_fetched} test plans for project {project_key}"
                )
                break

            start_at += max_results

    # ------------------------------------------------------------------
    # Lifecycle
    # ------------------------------------------------------------------

    def _project_entity(self, cloud_id: str, data: dict) -> JiraProjectEntity:
        name = data.get("name") or data["key"]
        return JiraProjectEntity(
            entity_id=f"{cloud_id}:{data['id']}",
            breadcrumbs=[],
            name=name,
            created_at=None,
            updated_at=None,
            project_id=str(data["id"]),
            project_name=name,
            project_key=data["key"],
            description=data.get("description"),
            web_url_value=self._build_project_url(data["key"]),
        )

    def _picks_by_site(
        self, node_selections: list[NodeSelectionData] | None, sites: dict[str, dict]
    ) -> dict[str, set[str] | None]:
        """What to read per site: ``None`` is the whole site, a set is those project ids.

        No selection is every site of the grant. A picked site the grant no longer
        reaches is skipped with a log line, not an error that would fail every read.
        """
        if not node_selections:
            return dict.fromkeys(sites)
        picks: dict[str, set[str] | None] = {}
        for selection in node_selections:
            metadata = selection.node_metadata or {}
            cloud_id = str(metadata.get("cloud_id") or "")
            project_id = str(metadata.get("project_id") or "")
            if (
                not cloud_id
                or selection.node_type not in ("site", "project")
                or (selection.node_type == "project" and not project_id)
            ):
                raise ValueError(f"Not a Jira site or project selection: {selection!r}")
            if cloud_id not in sites:
                self.logger.warning(
                    f"Skipping picked Jira site {cloud_id}: not among the grant's sites"
                )
            elif selection.node_type == "site":
                picks[cloud_id] = None
            elif picks.get(cloud_id, set()) is not None:
                picks.setdefault(cloud_id, set()).add(project_id)
        return picks

    async def generate_entities(
        self,
        *,
        cursor: SyncCursor | None = None,
        files: FileService | None = None,
        node_selections: list[NodeSelectionData] | None = None,
    ) -> AsyncGenerator[BaseEntity, None]:
        """Every project and issue of the picked sites and projects; no pick is every site.

        A picked project is resolved by id against
        its site's live project list; one no longer there is skipped with a log line.
        Ids carry the site, ``<cloudId>:<id>``: Jira mints project and issue ids per site.
        Zephyr is not read.
        """
        resources = await self._get_accessible_resources()
        if not resources:
            raise ValueError("No accessible Jira resources found")
        sites = {str(resource["id"]): resource for resource in resources if resource.get("id")}

        seen: set[str] = set()
        for cloud_id, picked in self._picks_by_site(node_selections, sites).items():
            self.site_url = (sites[cloud_id].get("url") or "").rstrip("/") or None
            self.base_url = f"https://api.atlassian.com/ex/jira/{cloud_id}"
            found: set[str] = set()
            # ``project_keys`` applies only to a whole-site read.
            async for data in self._list_projects(self._project_keys if picked is None else []):
                project_id = str(data["id"])
                if not data.get("key") or (picked is not None and project_id not in picked):
                    continue
                found.add(project_id)
                project = self._project_entity(cloud_id, data)
                if project.entity_id in seen:
                    continue
                seen.add(project.entity_id)
                yield project

                async for issue in self._generate_issue_entities(cloud_id, project):
                    if issue.entity_id not in seen:
                        seen.add(issue.entity_id)
                        yield issue

            for gone in sorted((picked or set()) - found):
                self.logger.warning(
                    f"Skipping picked Jira project {gone} on site {cloud_id}: "
                    "not on the site's project list"
                )

    async def validate(self) -> None:
        """Verify Jira OAuth2 token by calling accessible-resources endpoint."""
        resources = await self._get_accessible_resources()
        if not resources:
            raise SourceAuthError("Jira validation failed: no accessible resources found")
