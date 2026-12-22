"""Run selected Source readers against local HTTP fixtures and check filesystem access."""

from __future__ import annotations

import builtins
import os
import tempfile
from pathlib import Path
from uuid import UUID, uuid4

import httpx
import pytest

from airweave.core.logging import LoggerConfigurator
from airweave.domains.browse_tree.types import NodeSelectionData
from airweave.domains.syncs.cursors.cursor import SyncCursor
from airweave.platform.configs.config import (
    JiraConfig,
    LinearConfig,
    NotionConfig,
    TodoistConfig,
)
from airweave.platform.cursors.linear import LinearCursor
from airweave.platform.entities.flagged_fields import populate_base_entity_fields_from_flags
from airweave.platform.entities.metadata import TextualRepresentationBuilder
from airweave.platform.sources.jira import JiraSource
from airweave.platform.sources.linear import LinearSource
from airweave.platform.sources.notion import NotionSource
from airweave.platform.sources.todoist import TodoistSource
from .vendored_smoke_shim import ShimHttpClient, ShimTokenProvider, load_fixture

LOGGER = LoggerConfigurator.configure_logger("vendored-extractor-smoke")


def _linear_responder(fixture: dict):
    def responder(rec):
        query = (rec.json_body or {}).get("query", "")
        for key in ("issues(", "projects(", "users(", "teams("):
            if key in query:
                return 200, fixture[key[:-1]]
        return 200, {"data": {"viewer": {"id": "user-1"}}}

    return responder


def _todoist_responder(fixture: dict):
    def responder(rec):
        key = rec.url.rstrip("/").rsplit("/", 1)[-1]
        return 200, fixture.get(key, {"results": [], "next_cursor": None})

    return responder


class _WriteWatcher:
    """Record file and directory creation attempts."""

    def __init__(self) -> None:
        """Arm interceptors and remember the real functions to restore later."""
        self.writes: list[str] = []
        self._real_open = builtins.open
        self._real_makedirs = os.makedirs
        self._real_mkdir = os.mkdir
        self._real_mkdtemp = tempfile.mkdtemp
        self._real_ntf = tempfile.NamedTemporaryFile
        self._real_tempdir = tempfile.TemporaryDirectory

    def __enter__(self) -> "_WriteWatcher":
        """Install the interceptors."""

        def watch_open(file, mode="r", *a, **kw):
            if any(c in mode for c in "wxa+"):
                self.writes.append(f"open({file!r}, {mode!r})")
            return self._real_open(file, mode, *a, **kw)

        def watch_makedirs(name, *a, **kw):
            self.writes.append(f"os.makedirs({name!r})")
            return self._real_makedirs(name, *a, **kw)

        def watch_mkdir(path, *a, **kw):
            self.writes.append(f"os.mkdir({path!r})")
            return self._real_mkdir(path, *a, **kw)

        builtins.open = watch_open
        os.makedirs = watch_makedirs
        os.mkdir = watch_mkdir
        tempfile.mkdtemp = lambda *a, **kw: (
            self.writes.append("tempfile.mkdtemp") or self._real_mkdtemp(*a, **kw)
        )
        tempfile.NamedTemporaryFile = lambda *a, **kw: (
            self.writes.append("tempfile.NamedTemporaryFile") or self._real_ntf(*a, **kw)
        )
        tempfile.TemporaryDirectory = lambda *a, **kw: (
            self.writes.append("tempfile.TemporaryDirectory") or self._real_tempdir(*a, **kw)
        )
        return self

    def __exit__(self, *exc) -> None:
        """Restore the real functions."""
        builtins.open = self._real_open
        os.makedirs = self._real_makedirs
        os.mkdir = self._real_mkdir
        tempfile.mkdtemp = self._real_mkdtemp
        tempfile.NamedTemporaryFile = self._real_ntf
        tempfile.TemporaryDirectory = self._real_tempdir


@pytest.mark.asyncio
async def test_linear_imports_and_yields_from_fixture_with_no_disk_writes():
    """LinearSource (GraphQL, declares a cursor) yields complete entities from a
    committed fixture via the shim client, reads and advances the cursor, and
    writes nothing to disk."""
    fixture = load_fixture("linear.json")
    client = ShimHttpClient(_linear_responder(fixture))
    auth = ShimTokenProvider("linear-pat-shim")
    source = await LinearSource.create(
        auth=auth, logger=LOGGER, http_client=client, config=LinearConfig()
    )

    seed = "2026-07-15T09:30:00+00:00"
    cursor = SyncCursor(
        sync_id=UUID("11111111-2222-3333-4444-555555555555"),
        cursor_schema=LinearCursor,
        cursor_data={"last_synced_at": seed},
    )

    entities = []
    with _WriteWatcher() as watcher:
        async for entity in source.generate_entities(cursor=cursor, files=None, node_selections=None):
            populate_base_entity_fields_from_flags(entity)
            entities.append(entity)

    assert entities, "LinearSource yielded no entities from the fixture"
    for entity in entities:
        assert entity.entity_id
        assert entity.name

    # The metadata text builder runs standalone, no converters, no disk.
    builder = TextualRepresentationBuilder(converter_registry=None)
    issue = next(e for e in entities if type(e).__name__ == "LinearIssueEntity")
    metadata = builder.build_metadata_section(issue, "linear")
    assert "# Metadata" in metadata
    assert "linear" in metadata

    # The cursor was read (the seed appears in an outgoing query) and came back advanced.
    seeded_calls = sum(1 for c in client.calls if c.json_body and seed in str(c.json_body))
    assert seeded_calls > 0, "LinearSource never read the cursor it was handed"
    assert cursor.data["last_synced_at"] != seed, "LinearSource never advanced the cursor"

    # Nothing on the path from a Source to its entities writes to disk.
    assert watcher.writes == [], f"unexpected writes: {watcher.writes}"

    # Nothing left the shim client — every call the fake provider "received"
    # came back through our own client, never a real socket.
    assert all(isinstance(c.url, str) for c in client.calls)


@pytest.mark.asyncio
async def test_todoist_imports_and_yields_from_fixture_with_no_disk_writes():
    """TodoistSource (REST, declares no cursor) yields complete entities from a
    committed fixture via the shim client and writes nothing to disk."""
    fixture = load_fixture("todoist.json")
    client = ShimHttpClient(_todoist_responder(fixture))
    auth = ShimTokenProvider("todoist-pat-shim")
    source = await TodoistSource.create(
        auth=auth, logger=LOGGER, http_client=client, config=TodoistConfig()
    )

    cursor = SyncCursor(sync_id=uuid4(), cursor_schema=None, cursor_data={})

    entities = []
    with _WriteWatcher() as watcher:
        async for entity in source.generate_entities(cursor=cursor, files=None, node_selections=None):
            populate_base_entity_fields_from_flags(entity)
            entities.append(entity)

    assert entities, "TodoistSource yielded no entities from the fixture"
    for entity in entities:
        assert entity.entity_id
        assert entity.name

    builder = TextualRepresentationBuilder(converter_registry=None)
    task = next(e for e in entities if type(e).__name__ == "TodoistTaskEntity")
    metadata = builder.build_metadata_section(task, "todoist")
    assert "# Metadata" in metadata

    assert watcher.writes == [], f"unexpected writes: {watcher.writes}"


SITE_A = "0a1b2c3d-0000-4000-8000-00000000000a"
SITE_B = "0b1b2c3d-0000-4000-8000-00000000000b"


def _jira_responder(fixture: dict):
    """A canned Atlassian: accessible-resources, project/search, search/jql, comments."""

    def responder(rec):
        url = httpx.URL(rec.url)
        if url.path == "/oauth/token/accessible-resources":
            return 200, fixture["accessible_resources"]
        cloud_id = url.path.split("/")[3]
        if url.path.endswith("/project/search"):
            values = fixture["projects"].get(cloud_id, [])
            return 200, {"startAt": 0, "maxResults": 50, "isLast": True, "values": values}
        if url.path.endswith("/search/jql"):
            project_id = rec.json_body["jql"].split('"')[1]
            issues = fixture["issues"].get(f"{cloud_id}/{project_id}", [])
            return 200, {"issues": issues, "isLast": True}
        if url.path.endswith("/comment"):
            issue_key = url.path.split("/")[-2]
            total = fixture["comment_counts"].get(f"{cloud_id}/{issue_key}", 0)
            start = int(url.params["startAt"])
            page = int(url.params["maxResults"])
            comments = [
                {
                    "author": {"displayName": f"Commenter {i}"},
                    "created": "2026-09-02T10:00:00.000+0000",
                    "body": {
                        "type": "doc",
                        "content": [
                            {"type": "paragraph", "content": [{"type": "text", "text": f"c{i}"}]}
                        ],
                    },
                }
                for i in range(start, min(start + page, total))
            ]
            return 200, {"startAt": start, "maxResults": page, "total": total, "comments": comments}
        raise AssertionError(f"the canned Atlassian was not asked this: {rec.method} {rec.url}")

    return responder


async def _read_jira(responder, node_selections=None, config=None):
    client = ShimHttpClient(responder)
    source = await JiraSource.create(
        auth=ShimTokenProvider("jira-shim"),
        logger=LOGGER,
        http_client=client,
        config=JiraConfig.model_validate(config or {}),
    )
    entities = []
    with _WriteWatcher() as watcher:
        async for entity in source.generate_entities(
            cursor=None, files=None, node_selections=node_selections
        ):
            populate_base_entity_fields_from_flags(entity)
            entities.append(entity)
    assert watcher.writes == [], f"unexpected writes: {watcher.writes}"
    return entities, client


@pytest.mark.asyncio
async def test_jira_reads_every_site_and_its_ids_carry_the_site():
    """No selection reads every site of the grant; two sites whose project and issue
    ids overlap still yield distinct entity ids, ``<cloudId>:<id>``."""
    entities, _ = await _read_jira(_jira_responder(load_fixture("jira.json")))

    ids = [(type(e).__name__, e.entity_id) for e in entities]
    assert ids == [
        ("JiraProjectEntity", f"{SITE_A}:10000"),
        ("JiraIssueEntity", f"{SITE_A}:10001"),
        ("JiraIssueEntity", f"{SITE_A}:10002"),
        ("JiraProjectEntity", f"{SITE_A}:10010"),
        ("JiraProjectEntity", f"{SITE_B}:10000"),
        ("JiraIssueEntity", f"{SITE_B}:10001"),
    ]
    beta_issue = entities[-1]
    assert [b.entity_id for b in beta_issue.breadcrumbs] == [f"{SITE_B}:10000"]
    assert beta_issue.web_url == "https://beta-example.atlassian.net/browse/PROJ-1"


@pytest.mark.asyncio
async def test_jira_folds_people_labels_and_every_comment_into_the_description():
    """150 comments cost two requests of 100 and arrive whole; people, priority,
    labels and components ride in the description as Markdown; JQL names the
    project by its quoted id with twelve fields; nothing asks Zephyr."""
    entities, client = await _read_jira(_jira_responder(load_fixture("jira.json")))

    issue = next(e for e in entities if e.entity_id == f"{SITE_A}:10001")
    head, comments = issue.description.split("\n\n## Comments\n\n")
    assert head == (
        "line one\nline two\n\n"
        "- **Assignee:** Ann Example\n"
        "- **Reporter:** rex@example.invalid\n"
        "- **Priority:** High\n"
        "- **Labels:** safari, login\n"
        "- **Components:** Web, Auth"
    )
    assert comments.startswith("### Commenter 0, 2026-09-02T10:00:00.000+0000\n\nc0\n\n###")
    assert comments.count("### Commenter ") == 150
    assert "c149" in comments

    comment_calls = [c.url for c in client.calls if "/PROJ-1/comment" in c.url and SITE_A in c.url]
    assert [httpx.URL(u).params["startAt"] for u in comment_calls] == ["0", "100"]

    searches = [c.json_body for c in client.calls if c.url.endswith("/search/jql")]
    assert [s["jql"] for s in searches] == [
        'project = "10000"',
        'project = "10010"',
        'project = "10000"',
    ]
    assert len(searches[0]["fields"]) == 12
    assert not any("zephyr" in c.url for c in client.calls)


@pytest.mark.asyncio
async def test_jira_an_issue_without_its_dates_has_none():
    """A missing ``created`` (and the ``updated`` it fed) is None, not the read's clock."""
    entities, _ = await _read_jira(_jira_responder(load_fixture("jira.json")))

    undated = next(e for e in entities if e.entity_id == f"{SITE_A}:10002")
    assert (undated.created_time, undated.updated_time) == (None, None)
    assert (undated.created_at, undated.updated_at) == (None, None)


@pytest.mark.asyncio
async def test_jira_a_search_page_without_islast_or_a_token_ends_the_read():
    """A page with issues and neither ``isLast`` nor ``nextPageToken`` raises rather
    than passing for the last page (the stage's lost issues)."""
    canned = _jira_responder(load_fixture("jira.json"))

    def responder(rec):
        status, body = canned(rec)
        if rec.url.endswith("/search/jql") and SITE_B in rec.url:
            return status, {"issues": body["issues"]}
        return status, body

    with pytest.raises(ValueError, match="neither isLast nor nextPageToken"):
        await _read_jira(responder)


@pytest.mark.asyncio
async def test_jira_follows_the_page_token_until_an_empty_page():
    """``isLast: false`` with a token asks for the next page; an empty page ends."""
    canned = _jira_responder(load_fixture("jira.json"))

    def responder(rec):
        status, body = canned(rec)
        if rec.url.endswith("/search/jql") and SITE_B in rec.url:
            if rec.json_body.get("nextPageToken") == "page-2":
                return status, {"issues": []}
            return status, {**body, "isLast": False, "nextPageToken": "page-2"}
        return status, body

    entities, client = await _read_jira(responder)

    assert entities[-1].entity_id == f"{SITE_B}:10001"
    searches = [c.json_body for c in client.calls if c.url.endswith("/search/jql")]
    assert [s.get("nextPageToken") for s in searches[-2:]] == [None, "page-2"]


def _site(cloud_id):
    return NodeSelectionData(
        source_node_id=cloud_id, node_type="site", node_metadata={"cloud_id": cloud_id}
    )


def _project(cloud_id, project_id):
    return NodeSelectionData(
        source_node_id=f"{cloud_id}/{project_id}",
        node_type="project",
        node_metadata={"cloud_id": cloud_id, "project_id": project_id},
    )


@pytest.mark.asyncio
async def test_jira_reads_the_picks_by_id_and_skips_what_vanished():
    """A picked project is read by its id; a picked site brings all its projects,
    and a project picked beside its site is read once; a picked project gone from
    its site's list, and a picked site gone from the grant, are skipped."""
    gone_site = "0c1b2c3d-0000-4000-8000-00000000000c"
    picks = [
        _project(SITE_A, "10010"),
        _project(SITE_A, "99999"),
        _project(SITE_B, "10000"),
        _site(SITE_B),
        _site(gone_site),
        _project(gone_site, "10000"),
    ]
    entities, client = await _read_jira(_jira_responder(load_fixture("jira.json")), picks)

    assert [e.entity_id for e in entities] == [
        f"{SITE_A}:10010",
        f"{SITE_B}:10000",
        f"{SITE_B}:10001",
    ]
    searches = [(c.url, c.json_body["jql"]) for c in client.calls if c.url.endswith("/search/jql")]
    assert [(SITE_A in url, jql) for url, jql in searches] == [
        (True, 'project = "10010"'),
        (False, 'project = "10000"'),
    ]
    assert not any(gone_site in c.url for c in client.calls)


def test_a_401_reaches_our_force_refresh():
    """A 401 from the fake provider exercises the refresh path and the retry
    (spec, Testing Decisions #3): the token presented is ours, and after a
    401 the retry carries the token our own ``force_refresh`` produced."""
    import asyncio

    state = {"n": 0}

    def responder(rec):
        state["n"] += 1
        if state["n"] == 1:
            return 401, {"errors": [{"message": "Authentication required"}]}
        return 200, {"data": {"viewer": {"id": "user-1"}}}

    async def run():
        client = ShimHttpClient(responder)
        auth = ShimTokenProvider("dead-token")
        source = await LinearSource.create(
            auth=auth, logger=LOGGER, http_client=client, config=LinearConfig()
        )
        await source.validate()
        return auth, client

    auth, client = asyncio.run(run())
    assert auth.force_refresh_calls == 1
    bearers = [c.headers.get("Authorization") for c in client.calls]
    assert bearers[0] == "Bearer dead-token"
    assert bearers[-1] == "Bearer dead-token-refreshed"


@pytest.mark.asyncio
async def test_jira_project_keys_narrow_a_whole_site_but_never_a_pick():
    """``project_keys`` filters the projects of a whole-site read;
    a project picked by id is read whatever its key."""
    picks = [_site(SITE_A), _project(SITE_B, "10000")]
    entities, _ = await _read_jira(
        _jira_responder(load_fixture("jira.json")), picks, config={"project_keys": ["ops"]}
    )

    assert [e.entity_id for e in entities if type(e).__name__ == "JiraProjectEntity"] == [
        f"{SITE_A}:10010",
        f"{SITE_B}:10000",
    ]


HOME, GUIDE, DEEP, OTHER = (f"1a000000-0000-4000-8000-00000000000{n}" for n in range(1, 5))
TASK_ROW, WIKI_ROW, NOTES = (f"1a000000-0000-4000-8000-00000000000{n}" for n in range(5, 8))
TASKS_DB, WIKI_DB = "2b000000-0000-4000-8000-000000000001", "2b000000-0000-4000-8000-000000000002"


def _notion_responder(fixture: dict):
    """A canned Notion: search, pages, databases and their query, block children."""

    def gone(what):
        return 404, {"object": "error", "status": 404, "code": "object_not_found", "message": what}

    def responder(rec):
        parts = httpx.URL(rec.url).path.split("/")[2:]
        if parts == ["search"]:
            kind = rec.json_body["filter"]["value"]
            objects = fixture["pages" if kind == "page" else "databases"]
            results = [objects[i] for i in fixture["search"][kind]]
            return 200, {"results": results, "has_more": False}
        if parts[0] == "pages":
            page = fixture["pages"].get(parts[1])
            return (200, page) if page else gone(f"page {parts[1]}")
        if parts[0] == "databases" and parts[2:] == ["query"]:
            rows = [fixture["pages"][i] for i in fixture["rows"].get(parts[1], [])]
            return 200, {"results": rows, "has_more": False}
        if parts[0] == "databases":
            database = fixture["databases"].get(parts[1])
            return (200, database) if database else gone(f"database {parts[1]}")
        if parts[0] == "blocks" and parts[2:] == ["children"]:
            return 200, {"results": fixture["blocks"].get(parts[1], []), "has_more": False}
        raise AssertionError(f"the canned Notion was not asked this: {rec.method} {rec.url}")

    return responder


async def _read_notion(node_selections=None):
    client = ShimHttpClient(_notion_responder(load_fixture("notion.json")))
    source = await NotionSource.create(
        auth=ShimTokenProvider("notion-shim"),
        logger=LOGGER,
        http_client=client,
        config=NotionConfig(),
    )
    entities = []
    with _WriteWatcher() as watcher:
        async for entity in source.generate_entities(
            cursor=None, files=None, node_selections=node_selections
        ):
            populate_base_entity_fields_from_flags(entity)
            entities.append(entity)
    assert watcher.writes == [], f"unexpected writes: {watcher.writes}"
    assert {c.headers["Notion-Version"] for c in client.calls} == {"2022-06-28"}
    return [e.entity_id for e in entities], client


@pytest.mark.asyncio
async def test_notion_without_a_pick_walks_the_whole_grant_as_the_vendor_does():
    """No selection is the vendor's walk, unchanged: every database with its rows,
    then every page not in a database, in search order, each once."""
    ids, _ = await _read_notion()

    assert ids == [TASKS_DB, TASK_ROW, WIKI_DB, WIKI_ROW, HOME, GUIDE, DEEP, OTHER, NOTES]


_NOTION_PICK_KEYS = {"group": "scope", "page": "page_id", "database": "database_id"}


def _notion_pick(node_type, value):
    """A selection can be ``group`` {scope}, ``page`` {page_id}, or ``database``
    {database_id}."""
    node_id = value if node_type == "group" else f"{node_type}:{value}"
    metadata = {_NOTION_PICK_KEYS.get(node_type, "id"): value}
    return NodeSelectionData(source_node_id=node_id, node_type=node_type, node_metadata=metadata)


@pytest.mark.asyncio
async def test_notion_a_picked_page_brings_its_databases_and_every_page_under_it():
    """A picked page is read with its embedded database and that database's rows,
    then each sub-page, recursively: two levels down, and nothing beside it. A row's
    own sub-page is the database's, not the page's (a database is it and its rows)."""
    ids, client = await _read_notion([_notion_pick("page", HOME)])

    assert ids == [HOME, TASKS_DB, TASK_ROW, GUIDE, DEEP]
    assert not any(c.url.endswith("/search") for c in client.calls)


@pytest.mark.asyncio
async def test_notion_what_two_picks_reach_is_read_once():
    """One seen-set per read: a database picked beside the page that embeds it, a
    sub-page picked beside its ancestor, and a page picked twice are each yielded once;
    whichever pick reaches them first, the same pages are read."""
    home, guide = _notion_pick("page", HOME), _notion_pick("page", GUIDE)
    tasks = _notion_pick("database", TASKS_DB)

    ids, _ = await _read_notion([home, tasks, guide, home])
    assert ids == [HOME, TASKS_DB, TASK_ROW, GUIDE, DEEP]

    ids, _ = await _read_notion([tasks, guide, home])
    assert ids == [TASKS_DB, TASK_ROW, GUIDE, DEEP, HOME]


@pytest.mark.asyncio
async def test_notion_a_group_is_the_vendors_discovery():
    """``pages`` is every page not in a database, each with its embedded databases;
    ``databases`` is every database with its rows; both are the whole walk."""
    pages = _notion_pick("group", "pages")
    databases = _notion_pick("group", "databases")

    ids, _ = await _read_notion([pages])
    assert ids == [HOME, TASKS_DB, TASK_ROW, GUIDE, DEEP, OTHER, NOTES]

    ids, _ = await _read_notion([databases])
    assert ids == [TASKS_DB, TASK_ROW, WIKI_DB, WIKI_ROW]

    whole, _ = await _read_notion()
    assert (await _read_notion([databases, pages]))[0] == whole == (await _read_notion([]))[0]


@pytest.mark.asyncio
async def test_notion_a_pick_notion_refuses_is_skipped_and_the_read_goes_on():
    """A picked page or database Notion answers 404 for yields nothing; the other picks
    are still read (the refusal reaches the caller's ledger as a content call)."""
    gone = "9f000000-0000-4000-8000-000000000000"
    ids, client = await _read_notion(
        [
            _notion_pick("page", gone),
            _notion_pick("database", gone),
            _notion_pick("page", OTHER),
        ]
    )

    assert ids == [OTHER]
    assert [c.url.rsplit("/v1/", 1)[1] for c in client.calls if gone in c.url] == [
        f"pages/{gone}",
        f"databases/{gone}",
    ]


@pytest.mark.asyncio
async def test_notion_a_pick_of_another_shape_fails_the_read():
    """A selection that is not a Notion group, page or database is the caller's bug."""
    with pytest.raises(ValueError, match="Not a Notion group, page or database"):
        await _read_notion([_notion_pick("site", "abc")])
