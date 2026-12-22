"""The forked Airweave Source classes, driven under our client.

This module uses the configured Airweave backend directory:

    MOAT8_AIRWEAVE_BACKEND=/path/to/airweave/backend

⚠ **Set and pointing at a real checkout, and this module registers vendored Sources; otherwise it
registers none.** That is the whole of the switch, and it is deliberate that it is a *registration*
rather than a runtime error.

The ``started`` frame carries the names the worker can run, so a runtime pointed at a worker with no
fork asks for ``linear`` and is told *the worker has no Source named 'linear'; it knows
fixture.echo, fixture.entities* — which is a sentence a person can act on, and not the import
traceback of somebody else's package.

⚠ **The interpreter matters as much as the path.** The fork pins ``>=3.13,<3.14`` and brings four
dependencies of its own, so the worker has to run the fork's own environment —
``<backend>/.venv/bin/python`` — passed to the channel as ``MOAT8_WORKER_PYTHON``. The channel builds
the child's environment rather than inheriting one, so the eight non-secret variables the vendor's
settings object validates at import are supplied by us too; ``vendored/fork-environment.ts`` is the
one place that list is written down.

The original request adapter  needs no test-host edits in the fork: hard-coded provider
URLs travel back to Runtime, which controls the destination. The remaining experimental cohort
uses adapters for complete traversal, read-only auth and deferred files.

## What a Source is handed, and what it yields

    Source.create(auth=…, logger=…, http_client=…, config=…)
        auth        -> ours:  ``token.ChannelTokenProvider`` — their two-method protocol, answered
                              by the Source Runtime across the channel
        http_client -> ours:  `vendor_client.ChannelHttpClient`, the 12-member shim
        logger      -> theirs, as-is
        config      -> theirs, as-is

    source.generate_entities(cursor=SyncCursor(…), files=None, node_selections=None)

``files=None`` is the mode this worker runs in and it is a valid one: it yields metadata without
binaries. It is also the only mode available — their ``FileService`` writes to a temporary directory
and is not in the fork at all, and a binary never enters this process because the
bytes are already in ours.

## The two things carried over from the vendor's pipeline, and why they run **here**

 Both live in the pipeline this fork deleted, and without them a yielded
entity is unusable. Both run on *this* side of the wire, and neither could run on the other:

- **the flagged-field copy** (``entities/flagged_fields.py``) — applied **unconditionally**, before
  anything reads the entity, because 44 of 148 ``from_api`` constructors leave ``entity_id``/
  ``name``/the timestamps ``None`` until it runs and a per-Source rule is worse than a no-op. It
  mutates the model, so it has to happen before the dump — after the dump there is nothing left to
  copy *from*;
- **the metadata text builder's field walk** (``entities/metadata.py``) — the spec leaves which side
  of the wire it runs on open, and the code settles it: the walk reads
  ``entity.__class__.model_fields`` and each field's ``json_schema_extra`` flags. **None of that
  survives ``model_dump``**, so on the far side of the wire the same code would have nothing to
  read. What crosses is the walk's ordered ``[{label, value}]`` rather than the rendered section: the Vendored Normalizer lays the file out, and a Markdown blob it
  would have to unpick is not a thing to lay out.

Their two answers ride in one namespaced key beside the dump — see ``MOAT8_SIDECAR_KEY``.

## Scope of this file, and what arrives later

What is stored beside the Connection, and how an int64
  position makes a second lap. Here it is a value in and a value out.

 The translation itself
is ``failures.py`` and ``run.py``, the neutralised retry ladder is one file in the fork, and neither
cost this module a line — a vendored Source's failures reach the Runtime through the client and the
job's own ending, both of which already existed.
"""

from __future__ import annotations

import json
import os
import sys
from typing import Any, AsyncIterator, Callable, NamedTuple
from uuid import uuid4

from ..failures import ContentCalls
from ..outcomes import NamedFailure
from ..registry import JobRequest, WorkerServices, register

__all__ = [
    "FORK_BACKEND_ENV",
    "MOAT8_SIDECAR_KEY",
    "VENDORED_SOURCES",
    "CLIENT_PROBE_SOURCE",
    "TOKEN_PROBE_SOURCE",
    "OUTCOME_PROBE_SOURCE",
    "SSRF_PROBE_SOURCE",
    "IMPORT_PROBE_SOURCE",
    "SELECTION_PROBE_SOURCE",
]

#: Where a checkout of the fork's ``backend`` directory is. Named identically in
#: ``apps/api/src/modules/ingestion/vendored/fork-environment.ts``; the two must agree.
FORK_BACKEND_ENV = "MOAT8_AIRWEAVE_BACKEND"

#: **The one key this side adds to a dump, and everything it holds was computed from the live
#: entity object**.
#
#: The wire still carries the whole entity dump, unaltered — a superset, never a projection — and
#: this is the superset. It holds the two things a ``model_dump`` cannot: the entity's **class
#: name**, which is where a canonical Entity's ``kind`` comes from (the vendor's own
#: ``airweave_system_metadata.entity_type`` is filled by the pipeline we deleted, so it is ``None``
#: here), and the ordered **fields** the ported text builder's own walk would render.
#
#: One namespaced key rather than two loose fields, and never a vendor field overwritten: a reader
#: of a dump can tell at a glance which half is theirs and which is ours.
#: ``vendored/vendored-entity.ts`` spells this string on the other side; the two must agree.
MOAT8_SIDECAR_KEY = "moat8"

#: **One of our own selection ids, turned into the vendor's ``NodeSelectionData`` fields**. Raises for an id it cannot parse; ``_build_node_selections`` reports the id's
#: **shape** in that case, never the id itself — a person's own pick is not ours to put in a log line.
#: Per id rather than over the whole list: every row's own mapping (the site/project pair, the
#: `page:`/`database:` tag) reads one id at a time, and a batch signature would buy nothing over it.
SelectionAdapter = Callable[[str], dict[str, Any]]


class VendoredSourceRow(NamedTuple):
    """One `VENDORED_SOURCES` entry: the import, how a pick reaches it, and which calls are content.

    The
    shape a later field would otherwise be one silent reordering away from mixing up.
    """

    module_name: str
    class_name: str
    #: ``None`` for a row with no browse tree to translate ids from — see the table below.
    adapter: SelectionAdapter | None = None
    #: **Which of this Source's calls fetch the content of an object it has already listed**, and
    #: what a continuation of one carries. Every permanent refusal ends the read. Which call is which is *provider*
    #: knowledge, which is why it is declared beside the Source rather than read off a URL by the
    #: boundary; ``failures.FailureLedger`` is what does the reading.
    content_calls: ContentCalls | None = None
    #: **Shipped without a live pass**  — the TypeScript plugin's
    #: ``experimental`` slot, mirrored so the two registries read alike. ``_ImportProbeRun`` is what
    #: branches on it: an experimental row's import failure is
    #: yielded rather than raised, so it cannot end the boot check's probe for anyone else.
    experimental: bool = False
    #: New cohort only: opaque markers, translated and signed privately by Runtime.
    runtime_signed: bool = False
    #: Reviewed allocation errors which must be classified before generic status refusals.
    allocation_errors: tuple[tuple[int, tuple[str, ...]], ...] = ()
    #: GitHub primary allocation exhaustion carries numeric rate headers instead of a body code.
    github_rate_limit: bool = False


def _notion_selection_adapter(node_id: str) -> dict[str, Any]:
    """One of our own group/page/database ids, turned into the fork's ``NodeSelectionData`` fields. ``pages``/``databases`` are the two root groups; ``page:<uuid>``
    and ``database:<uuid>`` are a picked page or database, the uuid carried unwrapped — the tag is
    only what tells this adapter which call the id came from. Anything else raises,
    the same reason: a person's own pick is reported by its shape, never its
    characters.
    """
    if node_id in ("pages", "databases"):
        return {"source_node_id": node_id, "node_type": "group", "node_metadata": {"scope": node_id}}
    kind, sep, value = node_id.partition(":")
    if sep and value and kind in ("page", "database"):
        return {"source_node_id": node_id, "node_type": kind, "node_metadata": {f"{kind}_id": value}}
    raise ValueError(f"malformed notion selection id ({len(node_id)} characters)")


#: **A name, never a module path** [registry.py]. The job names a Source; this table is what turns
#: that into an import, on our side, from a list we wrote.
#
#: ``vendored.todoist-probe`` is not an adoption. GraphQL against REST, a declared cursor against none. and neither the shim, the bridge
#: nor the channel can tell them apart. Being in this table is not being in the catalog.
#
#: ⚠ **`linear` and `todoist` still have no selection adapter**: both declare
#: `selection: null` on their plugin — no browse tree is offered for either — so a job for them
#: always carries an empty `selection` and the row's `None` would never be asked to parse anything.
#: `notion`'s is `_notion_selection_adapter` above.
#
#: Every permanent refusal ends the read. is the right one for
#: both. ``notion`` below declares its own.
#: The fork's ``TodoistSource`` as the request-path probe, apart from the experimental ``todoist``
#: row. ``vendored-request-path.test.ts`` spells this string too.
TODOIST_PROBE_SOURCE = "vendored.todoist-probe"

VENDORED_SOURCES: dict[str, VendoredSourceRow] = {
    "linear": VendoredSourceRow("airweave.platform.sources.linear", "LinearSource"),
    # The probe-only row's pair, under a name no plugin registers, so
    # the request-path test keeps its REST-without-cursor Source when `todoist` became a real one.
    TODOIST_PROBE_SOURCE: VendoredSourceRow("airweave.platform.sources.todoist", "TodoistSource"),
    # The first experimental Source on the person's own OAuth app; the worker sees a token.
    "todoist": VendoredSourceRow("airweave.platform.sources.todoist", "TodoistSource", experimental=True),
    # Four more pasted-key experimental Sources, the same shape.
    "slab": VendoredSourceRow("airweave.platform.sources.slab", "SlabSource", experimental=True),
    "slite": VendoredSourceRow("airweave.platform.sources.slite", "SliteSource", experimental=True),
    "coda": VendoredSourceRow("airweave.platform.sources.coda", "CodaSource", experimental=True),
    "attio": VendoredSourceRow("airweave.platform.sources.attio", "AttioSource", experimental=True),
    # The one experimental Source with a config field: `base_url`
    # (a region select over three fixed hosts), read by `Document360Config` unchanged — no adapter.
    "document360": VendoredSourceRow(
        "airweave.platform.sources.document360", "Document360Source", experimental=True
    ),
    # Three more pasted-key experimental Sources, the same shape.
    "apollo": VendoredSourceRow("airweave.platform.sources.apollo", "ApolloSource", experimental=True),
    "calcom": VendoredSourceRow("airweave.platform.sources.calcom", "CalSource", experimental=True),
    "stripe": VendoredSourceRow("airweave.platform.sources.stripe", "StripeSource", experimental=True),
    # Four OAuth experimental Sources, own client, body auth.
    "asana": VendoredSourceRow("airweave.platform.sources.asana", "AsanaSource", experimental=True),
    "clickup": VendoredSourceRow("airweave.platform.sources.clickup", "ClickUpSource", experimental=True),
    "intercom": VendoredSourceRow("airweave.platform.sources.intercom", "IntercomSource", experimental=True),
    "hubspot": VendoredSourceRow("airweave.platform.sources.hubspot", "HubspotSource", experimental=True),
    # The person's own OAuth client, Basic auth at the token
    # endpoint, a mandatory PKCE pair and a rotating refresh token — all of it the platform side's
    # (`credential-renewal.ts`, `oauth-token-endpoint.ts`); this row is the same shape as the eight
    # experimental Sources above it.
    # Airtable is read by the native TypeScript Source; no worker registration.
    # Zoom is read by the native TypeScript Source; no worker registration.
    # monday's own OAuth 2.1 token endpoint and truncation (100 boards, 500 items each) are the
    # plugin's declarations, not this row's.
    "monday": VendoredSourceRow("airweave.platform.sources.monday", "MondaySource", experimental=True),
    # Teams and Outlook mail/calendar use native TypeScript Sources.
    # Remaining Sources: each new row uses opaque generation authority; only reviewed file jobs
    # receive the read-local DeferredFiles stand-in.
    "box": VendoredSourceRow("airweave.platform.sources.box", "BoxSource", experimental=True, runtime_signed=True),
    "onedrive": VendoredSourceRow("airweave.platform.sources.onedrive", "OneDriveSource", experimental=True, runtime_signed=True),
    "word": VendoredSourceRow("airweave.platform.sources.word", "WordSource", experimental=True, runtime_signed=True),
    "powerpoint": VendoredSourceRow("airweave.platform.sources.powerpoint", "PowerPointSource", experimental=True, runtime_signed=True),
    "onenote": VendoredSourceRow("airweave.platform.sources.onenote", "OneNoteSource", experimental=True, runtime_signed=True),
    "sharepoint": VendoredSourceRow("airweave.platform.sources.sharepoint", "SharePointSource", experimental=True, runtime_signed=True),
    "freshdesk": VendoredSourceRow("airweave.platform.sources.freshdesk", "FreshdeskSource", experimental=True, runtime_signed=True),
    "zendesk": VendoredSourceRow("airweave.platform.sources.zendesk", "ZendeskSource", experimental=True, runtime_signed=True),
    "salesforce": VendoredSourceRow("airweave.platform.sources.salesforce", "SalesforceSource", experimental=True, runtime_signed=True, allocation_errors=((403, ("REQUEST_LIMIT_EXCEEDED",)),)),
    "zoho_crm": VendoredSourceRow("airweave.platform.sources.zoho_crm", "ZohoCRMSource", experimental=True, runtime_signed=True),
    "servicenow": VendoredSourceRow("airweave.platform.sources.servicenow", "ServiceNowSource", experimental=True, runtime_signed=True),
    "github": VendoredSourceRow("airweave.platform.sources.github", "GitHubSource", experimental=True, runtime_signed=True, github_rate_limit=True),
    "gitlab": VendoredSourceRow("airweave.platform.sources.gitlab", "GitLabSource", experimental=True, runtime_signed=True),
    "bitbucket": VendoredSourceRow("airweave.platform.sources.bitbucket", "BitbucketSource", experimental=True, runtime_signed=True),
    "pipedrive": VendoredSourceRow("airweave.platform.sources.pipedrive", "PipedriveSource", experimental=True, runtime_signed=True),
    # Notion is native TypeScript (sources/notion); the old selection codec stays for baseline comparison only.
}

#: Not a provider's Source: a Source-shaped exerciser of the twelve client members. See below.
CLIENT_PROBE_SOURCE = "vendored.client-probe"

#: Not a provider's Source either: a Source-shaped exerciser of the **token protocol**.
TOKEN_PROBE_SOURCE = "vendored.token-probe"

#: Nor is this one: a Source-shaped exerciser of **what a failure becomes**. See below.
OUTCOME_PROBE_SOURCE = "vendored.outcome-probe"

#: Nor this: a real forked Source run with the vendor's **own** address check poisoned.
SSRF_PROBE_SOURCE = "vendored.ssrf-probe"

#: Nor this: the boot check's question, *does each of these Source classes import*.
#: ``vendored-worker-check.ts`` spells this string on the other side; the two must agree.
IMPORT_PROBE_SOURCE = "vendored.import-probe"

#: Nor this: a Source-shaped exerciser of the **selection adapter hook**.
#: Proves what ``notion`` will lean on before its row exists — that
#: the real ``_VendoredRun`` builds ``NodeSelectionData`` from a job's ``selection`` and hands it to
#: ``generate_entities`` — on a real spawned worker, with a fork present and no provider needed.
SELECTION_PROBE_SOURCE = "vendored.selection-probe"


def _build_node_selections(source: str, selection: list[str], adapter: SelectionAdapter | None) -> Any:
    """The vendor's own ``NodeSelectionData`` list, or ``None`` for the whole-grant read.

    ``None`` for an empty selection or a row with no adapter — both are read by the vendor's own
    Sources as *no pick*, and a row with nothing to translate with must not be asked to. Otherwise
    every id is turned into the vendor's shape by the row's own adapter, one id at a time; an id it
    cannot parse ends the read ``fatal``, naming the id's **shape** — its length, never its
    characters — because a person's own pick belongs to them and not in a log line.
    """
    if not selection or adapter is None:
        return None

    from airweave.domains.browse_tree.types import NodeSelectionData

    selections = []
    for node_id in selection:
        try:
            fields = adapter(node_id)
        except Exception as error:  # noqa: BLE001 — only the shape is reported, never the id or
            # the adapter's own message, which a careless future adapter could have built from it
            raise NamedFailure(
                "fatal",
                f"the {source} selection adapter could not parse a {len(node_id)}-character id "
                f"({type(error).__name__})",
            ) from error
        selections.append(NodeSelectionData(**fields))
    return selections


def _import_source(module_name: str, class_name: str) -> Any:
    """Import one Source class, and turn an import failure into a named outcome.

    A worker pays for the Source it was asked for, not for the vendor's catalogue.
    """
    try:
        module = __import__(module_name, fromlist=[class_name])
        return getattr(module, class_name)
    except BaseException as error:  # noqa: BLE001 — the runtime gets a name for everything
        raise NamedFailure(
            "fatal",
            f"the fork's {class_name} could not be imported from {module_name}: {type(error).__name__}: {error}",
        ) from error


def _sidecar_fields(text: Any, entity: Any, *, source: str, dump: dict[str, Any]) -> list[dict[str, str]]:
    """The ordered ``[{label, value}]`` the vendor's own text builder would render.

    **Their walk and their formatter, called and not copied.** Both are private on
    ``TextualRepresentationBuilder`` (``entities/metadata.py``), and a copy here would be a second
    opinion about which of 148 entity classes' fields carry prose — one that drifts silently the
    first time the fork is re-pulled. What is ours is only the shape it rides in: the *rendered*
    section ``build_metadata_section`` returns is a layout, and the layout is the Vendored
    Normalizer's to decide.

    The labels are the builder's own — ``due_date`` → ``Due Date`` — because they are what a person
    reads in the file, and a second spelling invented here would have to be explained per Source.
    Their fixed ``Source``/``Type``/``Name``/``Path`` header lines are not in the walk and are not
    added back: the first two say nothing the front matter does not, and the other two are the
    Entity's own ``title`` and ``breadcrumbs``.
    """
    fields = [
        {"field": name, "label": name.replace("_", " ").title(), "value": text._format_value(value)}
        for name, value in text._extract_embeddable_fields(entity).items()
    ]
    if source == "notion" and type(entity).__name__ == "NotionPageEntity" and isinstance(dump.get("content"), str):
        # Notion renders the raw body and already drops this exact metadata copy.
        fields = [field for field in fields if field["field"] != "content" or field["value"] != dump["content"]]
    return fields


class _VendoredRun:
    """One forked Source class, constructed for one job and driven to exhaustion."""

    def __init__(self, row: VendoredSourceRow, job: JobRequest, services: WorkerServices) -> None:
        self._module_name = row.module_name
        self._class_name = row.class_name
        self._job = job
        self._services = services
        self._adapter = row.adapter
        self._runtime_signed = row.runtime_signed
        self._cursor: Any = None
        # ⚠ **Here, and not in ``run.run_one_job``**: the ledger is one per read and is
        # built before the job frame has been parsed, so a run being constructed is the first moment
        # anything in this process knows which Source it is carrying. The row is handed over whole
        # rather than looked up again by name — `run.py` would need this module's table to do that,
        # and the probes below have no row in it at all.
        services.failures().reads_content_with(row.content_calls)
        services.failures().names_allocation_errors(row.allocation_errors)
        services.failures().reads_github_quota_headers(row.github_rate_limit)

    def cursor_out(self) -> Any:
        # Read *out* after the generator is exhausted, which is the only moment the vendor's own
        # pipeline read it either.
        return None if self._cursor is None else self._cursor.data

    async def entities(self) -> AsyncIterator[Any]:
        source_class = _import_source(self._module_name, self._class_name)

        from airweave.core.logging import LoggerConfigurator
        from airweave.domains.syncs.cursors.cursor import SyncCursor
        from airweave.platform.entities.flagged_fields import populate_base_entity_fields_from_flags
        from airweave.platform.entities.metadata import TextualRepresentationBuilder

        # ⚠ Before a client or a token is spent: a selection this row's adapter cannot parse should
        # not cost either first.
        node_selections = _build_node_selections(self._job.source, self._job.selection, self._adapter)

        config_class = getattr(source_class, "config_class", None)
        config_value = self._job.config if isinstance(self._job.config, dict) else {}
        config = None if config_class is None else config_class.model_validate(config_value)

        client = self._services.http_client(runtime_signed=self._runtime_signed)
        source = await source_class.create(
            # It declares refresh support and
            # answers both of the vendor's two methods across the channel, so a `401` inside this
            # Source class reaches the Runtime's single-flight renewal and the retry it makes
            # carries the token that renewal produced. No file under the vendor's Source tree is
            # touched to achieve it — `linear.py` already reads `self.auth.supports_refresh` and
            # calls `force_refresh()` itself.
            auth=self._services.auth(),
            # Theirs, as-is [spec]. It writes to standard error, which the channel keeps as the
            # worker's own voice precisely so one `print()` in fifty-odd thousand lines cannot
            # corrupt a frame.
            logger=LoggerConfigurator.configure_logger(f"moat8.vendored.{self._job.source}"),
            http_client=client,
            config=config,
        )

        # ⚠ `sync_id` is theirs and means nothing here — the cursor is an in-memory object with no
        # database behind it, and a fresh UUID is what says so.
        self._cursor = SyncCursor(
            sync_id=uuid4(),
            cursor_schema=getattr(source_class, "cursor_class", None),
            cursor_data=self._job.cursor if isinstance(self._job.cursor, dict) else None,
        )

        text = TextualRepresentationBuilder()
        from ..deferred_files import DeferredFiles
        files = DeferredFiles(self._job.source) if self._job.deferred_files else None

        try:
            # ⚠ `files=None`: metadata without binaries, and the only mode this worker has. Their
            # `FileService` is the single writer on the whole path and it is not in the fork.
            async for entity in source.generate_entities(cursor=self._cursor, files=files, node_selections=node_selections):
                # ⚠ **Unconditionally, and before anything reads the entity**. It fills `entity_id`/`name`/the timestamps from a flagged field when the
                # constructor did not, which 44 of 148 of them do not; for `linear` it is a proven
                # no-op [prototype §12], and a Source-by-Source rule is the alternative this refuses.
                # It also has to run *before* the text builder, which reads `entity.name`.
                populate_base_entity_fields_from_flags(entity)

                # **The whole entity dump, unaltered** — a superset, never a projection. What a
                # vendored entity becomes is still undecided, and
                # this wire must not be able to force that answer.
                dump = entity.model_dump(mode="json")
                if files is not None:
                    dump.pop("local_path", None)

                # The superset, in one key of ours: what the dump cannot carry. See
                # `MOAT8_SIDECAR_KEY` for why both halves are computed here rather than over there.
                dump[MOAT8_SIDECAR_KEY] = {
                    "entityType": type(entity).__name__,
                    "fields": _sidecar_fields(text, entity, source=self._job.source, dump=dump),
                }
                if files is not None:
                    descriptor = files.take(entity)
                    if descriptor is not None:
                        dump[MOAT8_SIDECAR_KEY]["file"] = descriptor
                yield dump
        finally:
            if files is not None:
                files.close()
            await client.aclose()


class _ClientProbeRun:
    """A Source-shaped exerciser of all twelve client members.

    Not a provider's Source and not pretending to be one. It exists because the box that has to be
    checked is *"all 12 client members are implemented, and a Source calling any of them behaves"* —
    and no real Source calls all twelve: ``linear`` with ``files=None`` never streams, and nothing in
    the catalogue sends ``OPTIONS``. A test that only ran ``linear`` would leave five members
    asserted in prose.

    Everything it reports is observable from outside: the test's fake provider sees each request
    arrive, and the runtime's transport sees each one leave. What crosses back in the entity is what
    the *shim* saw, so the two halves have to agree.

    It also runs the **vendor's own** ``raise_for_status`` over our rebuilt responses, which is the
    other half of the same box: the duck typing stops at the response type, and their status
    handling has to work against ours unchanged.
    """

    def __init__(self, job: JobRequest, services: WorkerServices) -> None:
        self._job = job
        self._services = services

    def cursor_out(self) -> Any:
        return None

    async def entities(self) -> AsyncIterator[Any]:
        import httpx

        from airweave.domains.sources.token_providers.protocol import AuthProviderKind
        from airweave.platform.sources.http_helpers import raise_for_status

        config = self._job.config if isinstance(self._job.config, dict) else {}
        base = str(config.get("baseUrl", "http://127.0.0.1:1/"))
        client = self._services.http_client()

        # ⚠⚠ **What the Source *attempted*, counted on the Source's own side of the wire.**
        #
        # This is what makes the boundary hold by construction rather than by a list of paths. The
        # test asserts a chain of exact equalities across three independent records — what the
        # Source called, what the runtime was asked to perform, and what the provider received — and
        # a call answered anywhere but by the provider breaks one of them arithmetically. Without
        # this record a shim that answered a member locally drops one from the runtime's record
        # *and* one from the provider's, so both stay equal to each other and nothing notices.
        attempted: list[str] = []

        async def seen(member: str, call: Any) -> dict[str, Any]:
            attempted.append(member)
            response = await call
            return {
                "member": member,
                "responseType": f"{type(response).__module__}.{type(response).__name__}",
                "isRealHttpxResponse": isinstance(response, httpx.Response),
                "status": response.status_code,
                "isSuccess": response.is_success,
                "contentType": response.headers.get("content-type"),
                "body": response.text,
            }

        members = [
            await seen("request", client.request("GET", f"{base}/verb/request")),
            await seen("get", client.get(f"{base}/verb/get", params={"page": "2"})),
            await seen("post", client.post(f"{base}/verb/post", json={"said": "post"})),
            await seen("put", client.put(f"{base}/verb/put", json={"said": "put"})),
            await seen("delete", client.delete(f"{base}/verb/delete")),
            await seen("patch", client.patch(f"{base}/verb/patch", json={"said": "patch"})),
            await seen("head", client.head(f"{base}/verb/head")),
            await seen("options", client.options(f"{base}/verb/options")),
        ]

        # `stream` — the ninth member, and an async context manager rather than a coroutine.
        attempted.append("stream")
        async with client.stream("GET", f"{base}/stream") as response:
            chunks = [chunk.decode("utf-8") async for chunk in response.aiter_bytes()]
        streamed = {
            "member": "stream",
            "isRealHttpxResponse": isinstance(response, httpx.Response),
            "status": response.status_code,
            "chunks": chunks,
            "joined": "".join(chunks),
        }

        # `timeout` — the twelfth member, a property **with a setter**, and it reaches the wire: the
        # request below carries `timeoutMs: 5000`, which the test reads off the transport.
        timeout_before = client.timeout
        client.timeout = 5.0
        timed = await seen("timeout", client.get(f"{base}/verb/after-timeout-set"))

        # The vendor's own status handling, over responses this shim built.
        translated = []
        for status in (401, 403, 404, 429, 500):
            attempted.append(f"status/{status}")
            response = await client.get(f"{base}/status/{status}")
            try:
                raise_for_status(
                    response,
                    source_short_name="vendored.client-probe",
                    token_provider_kind=AuthProviderKind.STATIC,
                )
            except BaseException as error:  # noqa: BLE001 — the name is the assertion
                translated.append({"status": status, "raised": type(error).__name__})
            else:
                translated.append({"status": status, "raised": None})

        # A request the runtime refuses outright has no status to report, so it raises rather than
        # fabricating one. ⚠ **What it raises is in httpx's own family**: a Source's error handling is written against
        # `httpx.RequestError`, and a `RuntimeError` of ours would have walked past every one of
        # those handlers. Both facts are reported, because "it raised something" is not the claim.
        attempted.append("refused-destination")
        try:
            await client.get("https://a-host-the-runtime-never-allowed.invalid/x")
        except BaseException as error:  # noqa: BLE001
            refused = {
                "raised": type(error).__name__,
                "message": str(error),
                "isHttpxRequestError": isinstance(error, httpx.RequestError),
                "isHttpxTransportError": isinstance(error, httpx.TransportError),
                # ⚠ Read, not merely present: `httpx.RequestError.request` *raises* when the
                # exception was built without one, and reading it is the first thing a handler
                # written against httpx does.
                "requestUrl": str(getattr(error, "request", None) and error.request.url),
            }
        else:
            refused = {"raised": None, "message": "", "isHttpxRequestError": False, "isHttpxTransportError": False, "requestUrl": ""}

        # ⚠ **Everything above was provoked on purpose, and the boundary recorded all of it.**
        # A read that ends with failures the Source never surfaced is reported as that failure
        # rather than as `done`  — which is right for a Source reading a
        # corpus and wrong for a probe whose whole job is to hit five statuses and a refused
        # destination. This is the door only our own Sources can reach, and this is it being used
        # for the one thing it is for.
        self._services.failures().forget()

        # `aclose` and `is_closed` — the tenth and eleventh.
        closed_before = client.is_closed
        await client.aclose()
        attempted.append("after-close")
        try:
            await client.get(f"{base}/verb/after-close")
        except BaseException as error:  # noqa: BLE001
            after_close = f"{type(error).__name__}: {error}"
        else:
            after_close = "the client answered after aclose()"

        yield {
            "kind": "client-probe",
            # In order, and named — so a test can say *which* call went missing, not only that one
            # did. ⚠ Two of these never reach a provider and both are deliberate: the runtime
            # refuses `refused-destination` before a socket opens, and `after-close` never leaves
            # the shim at all.
            "attempted": attempted,
            "members": members,
            "stream": streamed,
            "timeout": {"before": timeout_before, "after": client.timeout, "request": timed},
            "raiseForStatus": translated,
            "refusedByTheRuntime": refused,
            "isClosed": {"before": closed_before, "after": client.is_closed},
            "afterClose": after_close,
        }


class _TokenProbeRun:
    """A Source-shaped exerciser of the vendor's token protocol.

    Not a provider's Source and not pretending to be one. It exists because two of this ticket's
    claims are about the **general vendored path** and cannot honestly be made on `linear`:

    - ⚠ `linear` is `oauth2-access-only`. Linear issues no refresh token, `isRenewable` answers
      `False`, and a 401 there is truthfully a Connection that needs the user — so *a 401 reaches
      our renewal and the retry carries the new token* has to be shown with a credential that can
      actually be renewed, on a path no connector is special-cased into;
    - no adopted Source can *report* what its token provider told it, because no adopted Source is
      ours to edit. Everything below is observable from outside as well — the fake provider sees two
      requests and two different bearers — but the two records have to agree, which is what catches
      a shim that answered a call locally [`_ClientProbeRun`'s own note on the same trap].

    ⚠ **The 401 dance below is `linear.py`'s, line for line**: ask for a token, present it, and on a
    `401` — *if the provider says it supports refresh* — force a refresh, rewrite the header and
    retry the same request. That is the vendor's own code path, reproduced here so it can be
    observed; `linear-*.test.ts` drives the real one.
    """

    def __init__(self, job: JobRequest, services: WorkerServices) -> None:
        self._job = job
        self._services = services

    def cursor_out(self) -> Any:
        return None

    async def entities(self) -> AsyncIterator[Any]:
        from airweave.domains.sources.token_providers.protocol import (
            SourceAuthProvider,
            TokenProviderProtocol,
        )
        from airweave.domains.sources.token_providers.static import StaticTokenProvider

        auth = self._services.auth()

        # ⚠ `isinstance` works and `issubclass` raises, because their protocol carries non-method
        # members. Both are reported, because the second is the one somebody
        # writes by reflex and the trap should be visible rather than remembered.
        try:
            issubclass_raised = None
            issubclass_answer: Any = issubclass(type(auth), TokenProviderProtocol)
        except TypeError as error:
            issubclass_answer = None
            issubclass_raised = type(error).__name__

        config = self._job.config if isinstance(self._job.config, dict) else {}
        base = str(config.get("baseUrl", "http://127.0.0.1:1/"))
        client = self._services.http_client(runtime_signed=config.get("runtimeSigned") is True)
        presented: list[str] = []

        async def call(token: str) -> Any:
            presented.append(token)
            return await client.get(f"{base}/needs-auth", headers={"Authorization": f"Bearer {token}"})

        try:
            first_token = await auth.get_token()
            response = await call(first_token)

            second_token = None
            refusal = None
            second_status = None
            cached_status = None
            received = response.text
            if response.status_code == 401 and auth.supports_refresh:
                try:
                    second_token = await auth.force_refresh()
                except NamedFailure as failure:
                    refusal = {"kind": failure.kind, "reason": failure.reason}
                if second_token is not None:
                    if config.get("cachedHeaderRetry") is True:
                        cached_status = (await call(first_token)).status_code
                        if cached_status == 401:
                            second_token = await auth.force_refresh()
                    second_response = await call(second_token)
                    second_status = second_response.status_code
                    received = second_response.text

            yield {
                "kind": "token-probe",
                # The protocol facts, asserted by the vendor's own runtime-checkable Protocol.
                "isTokenProvider": isinstance(auth, TokenProviderProtocol),
                "isSourceAuthProvider": isinstance(auth, SourceAuthProvider),
                "issubclassRaised": issubclass_raised,
                "issubclassAnswer": issubclass_answer,
                # ⚠ **Not theirs.** `StaticTokenProvider` exists and satisfies the same protocol from
                # a fixed string; that we do not inherit from it is what makes "a Source is written
                # against the protocol" a demonstrated fact.
                "isTheirStaticProvider": isinstance(auth, StaticTokenProvider),
                "providerKind": str(getattr(auth.provider_kind, "value", auth.provider_kind)),
                "supportsRefresh": auth.supports_refresh,
                # What the Source presented, in order, counted on **this** side of the wire.
                "presented": presented,
                "firstStatus": response.status_code,
                "secondStatus": second_status,
                "refusal": refusal,
                **({"cachedStatus": cached_status, "received": received} if config.get("cachedHeaderRetry") is True else {}),
            }
        finally:
            # The `401` above is provoked, not suffered — see `_ClientProbeRun`'s note on the same
            # call.
            self._services.failures().forget()
            await client.aclose()


#: **The rows the outcome probe reads with**, deliberately not in ``VENDORED_SOURCES``:
#: being in that table is being a Source a person's Vault is read with. Both declare the same two
#: content calls and differ only in how their provider pages — a **cursor**, which is only ever sent
#: on a continuation, and an **offset**, whose first page carries it as ``0``. Notion brings the
#: real cursor with it.
_OUTCOME_PROBE_ROWS: dict[str, VendoredSourceRow] = {
    kind: VendoredSourceRow(
        __name__,
        "_OutcomeProbeRun",
        content_calls=ContentCalls(parameter, ("GET /content/{id}", "POST /content/{id}/query")),
    )
    for kind, parameter in (("cursor", "start_cursor"), ("offset", "startAt"))
}


class _OutcomeProbeRun:
    """A Source-shaped exerciser of **what a provider failure becomes**.

    Not a provider's Source. It exists because the translation this ticket owns has two halves that
    reach the Runtime by two different routes, and no adopted Source can demonstrate both — a Source
    is not ours to edit, and ``linear``'s own error isolation decides for itself which of the two
    happens:

    - ``mode: "raise"`` — the vendor's ``raise_for_status`` runs over the response our shim built,
      and whatever it raises is allowed to **escape** the generator. That is the path
      ``run._outcome_of`` answers, and the ledger is cleared first so that the outcome the Runtime
      receives can only have come from the exception.
    - ``mode: "swallow"`` — the same call, with the vendor's exception caught and dropped exactly
      the way ``linear.py``'s ``_generate_entities_safe`` drops it, and the generator then ends
      **normally**. That is the path the ledger answers, and it is the one that decides whether a
      swallowed refusal is a Vault with a hole in it or a read that says so.

    Through
    a real row's own field, and on both readings of a paging parameter, a cursor and an offset, which
    no one row could show.

    ``paths`` walks more than one, in order, so a read can meet many failures the way a Source with
    four collections does; ``refreshTimes`` calls ``auth.force_refresh()`` that many times after
    them, which is the vendor's own answer to a ``401`` and the only failure a Source can still
    resolve. Together they are the shape a swallowed refusal takes across collections — including
    the shapes that are *not* one-to-one, which is what the ledger's own bookkeeping has to survive:
    more refusals than refreshes, and more refreshes than refusals.
    """

    def __init__(self, job: JobRequest, services: WorkerServices) -> None:
        self._job = job
        self._services = services

    def cursor_out(self) -> Any:
        return None

    async def entities(self) -> AsyncIterator[Any]:
        from airweave.domains.sources.token_providers.protocol import AuthProviderKind
        from airweave.platform.sources.http_helpers import raise_for_status

        config = self._job.config if isinstance(self._job.config, dict) else {}
        base = str(config.get("baseUrl", "http://127.0.0.1:1/"))
        raw_paths = config.get("paths")
        paths = [str(one) for one in raw_paths] if isinstance(raw_paths, list) else [str(config.get("path", "/status/500"))]
        mode = str(config.get("mode", "raise"))
        # ⚠ **The test rows.** The job names one, and what reaches the ledger is a real
        # ``VendoredSourceRow``'s ``content_calls`` field — the same field and door Notion uses. Naming a row rather than spelling the calls out
        # in the config keeps the declaration in the shape production declares it in; there are two
        # because the two Sources page differently and both readings have to be proved.
        row = _OUTCOME_PROBE_ROWS.get(str(config.get("contentRow", "")))
        if row is not None:
            self._services.failures().reads_content_with(row.content_calls)
        # A JSON body turns the probe's call into a `POST` — Notion's own shape for a database query,
        # whose cursor rides in the body and not in the query string.
        body = config.get("body")

        client = self._services.http_client()
        try:
            # An entity before the failures, so a test can tell *the read produced nothing* apart
            # from *the read produced a prefix and then failed* — which is the whole difference
            # between the two modes.
            yield {"kind": "outcome-probe", "before": paths}

            for path in paths:
                url = f"{base}{path}"
                response = await (client.get(url) if body is None else client.post(url, json=body))
                try:
                    raise_for_status(
                        response,
                        source_short_name="vendored.outcome-probe",
                        token_provider_kind=AuthProviderKind.OAUTH,
                    )
                except Exception:
                    if mode != "swallow":
                        # Cleared so the outcome can only be the exception's [see the docstring].
                        self._services.failures().forget()
                        raise
                    # ⚠ `except Exception`, verbatim, because that is what the vendor's own
                    # per-entity isolation is: their exceptions are `Exception`s, and this is what
                    # happens to one — the collection stops and the walk carries on.

            for _ in range(int(config.get("refreshTimes", 0) or 0)):
                await self._services.auth().force_refresh()
        finally:
            await client.aclose()


class _SsrfProbeRun:
    """**A real forked Source, run with the vendor's own address check rigged to explode**.

    Not inherited"* and that *"nothing in it
    survives"*. Grep says nothing on the request path imports it; this says something stronger,
    because grep cannot see a call made through an attribute or through a pydantic validator:
    ``validate_url`` and ``validate_host`` are replaced with functions that **raise**, and then
    ``linear`` — a real Source of theirs, unedited — is driven to exhaustion against a real provider.

    Every entity still arrives. If any part of the vendored path depended on the vendor's own
    address checking, this read would end in an ``AssertionError`` instead.

    ⚠⚠ **Patching the module is not enough on its own, and that is the trap this is written
    around.** Both of their callers do ``from airweave.platform.utils.ssrf import validate_host,
    validate_url``, which **binds the functions into the importing module's globals** — so a module
    that was already imported holds its own reference and never looks at ``ssrf`` again. Today's
    order happens to be kind (their config modules are imported by the Source class *after* this
    poisons the module, so they bind the poisoned functions), and *happens to be* is not a property.
    So every live binding under ``airweave.*`` is replaced as well, and the read ends by **sweeping
    them again**: ``unpoisonedBindings`` is what the test asserts is empty, which is the difference
    between *we patched something* and *nothing that could have been called escaped*.

    ⚠ **That assertion cannot go red today, and it is kept for the day it can.** Under the current
    import order the module patch alone already reaches both callers, so deleting the sweep below
    leaves the suite green — verified. It is a guard against an order that has not happened yet: a
    probe, a future adopted Source or an import moved to module scope that pulls
    ``platform/configs`` in before this runs. Written down so nobody reads the sweep as load-bearing
    for today's green run, and nobody deletes it as dead code either.

    ⚠ **Their module is imported, and that is not the same as being relied on.** It is reached from
    their pydantic *config* validators (``platform/configs/config.py``), which every Source class
    drags in through its ``config_class`` — so ``sys.modules`` holds it before a single request is
    made. A test asserting *not imported* would therefore be asserting something false about a
    Source we have adopted. What is reported here instead is the fact that matters: it was never
    **called**, on a read that made four requests through our transport and had one refused by our
    own address policy.

    ⚠ Nothing is put back afterwards, and nothing needs to be: a worker is one process per read, so the poisoned module dies with the job that poisoned it.
    """

    #: The two entry points their module offers a caller. Both are replaced, wherever they are bound.
    VENDOR_CHECKS = ("validate_url", "validate_host")

    def __init__(self, job: JobRequest, services: WorkerServices) -> None:
        self._job = job
        self._services = services
        row = VENDORED_SOURCES["linear"]
        self._inner = _VendoredRun(row, job, services)

    def cursor_out(self) -> Any:
        return self._inner.cursor_out()

    def _bindings(self, ssrf: Any) -> list[tuple[str, str, Any]]:
        """Every live reference to one of their checks under ``airweave.*``, poisoned or not.

        A binding is theirs if the function's ``__module__`` is their module — or ours, once it has
        been replaced, since a poisoned function is defined here.
        """
        found: list[tuple[str, str, Any]] = []
        for name, module in list(sys.modules.items()):
            if not name.startswith("airweave") or module is None:
                continue
            for check in self.VENDOR_CHECKS:
                bound = getattr(module, check, None)
                if callable(bound) and getattr(bound, "__module__", None) in (ssrf.__name__, __name__):
                    found.append((name, check, bound))
        return found

    async def entities(self) -> AsyncIterator[Any]:
        from airweave.platform.utils import ssrf

        called: list[str] = []

        def poison(name: str) -> Any:
            def refuse(value: Any, **_kwargs: Any) -> Any:
                called.append(f"{name}({value!r})")
                raise AssertionError(
                    f"the vendored path called {name} instead of the worker adapter"
                )

            refuse.moat8_poisoned = True  # type: ignore[attr-defined]
            return refuse

        # The module first, which is what anything imported *later* will read — and then every
        # module that already took its own copy. See the docstring: the second half is the one that
        # matters, because both of their callers import the functions by name.
        for check in self.VENDOR_CHECKS:
            setattr(ssrf, check, poison(check))
        patched: list[str] = []
        for name, check, _bound in self._bindings(ssrf):
            if name == ssrf.__name__:
                continue
            setattr(sys.modules[name], check, poison(check))
            patched.append(f"{name}.{check}")

        entities = 0
        async for entity in self._inner.entities():
            entities += 1
            yield entity

        # ⚠ A request our own policy refuses, made *after* the Source has finished, so the reason
        # the Runtime reports can be read beside the count above: the refusal has to be **ours**.
        refusal = ""
        config = self._job.config if isinstance(self._job.config, dict) else {}
        refused_url = config.get("refusedUrl")
        if isinstance(refused_url, str) and refused_url:
            client = self._services.http_client()
            try:
                await client.get(refused_url)
            except Exception as error:  # noqa: BLE001 — the message is the assertion; a refusal is an httpx error
                refusal = f"{type(error).__name__}: {error}"
            finally:
                # The refusal above is provoked, not suffered — the ledger would otherwise report it
                # as a hole in a Vault that has none.
                self._services.failures().forget()
                await client.aclose()

        # ⚠ The sweep **after** the read, which is what makes this a claim rather than an effort:
        # by now the Source class, its config model and everything they drag in have been imported,
        # so this is the complete set of places their check could have been called from.
        bindings = self._bindings(ssrf)
        yield {
            "kind": "ssrf-probe",
            "entities": entities,
            "vendorChecksCalled": called,
            "vendorModuleImported": "airweave.platform.utils.ssrf" in sys.modules,
            "patchedBindings": sorted(patched),
            "liveBindings": sorted(f"{name}.{check}" for name, check, _ in bindings),
            "unpoisonedBindings": sorted(
                f"{name}.{check}" for name, check, bound in bindings if not getattr(bound, "moat8_poisoned", False)
            ),
            "refusal": refusal,
        }


class _ImportProbeRun:
    """Import the class of every Source the job names, and nothing more.

    The boot check's probe. ``_register_when_the_fork_is_here`` announces a name after one ``isdir``,
    so a fork whose import chain regressed used to boot green and fail a person's first read; this
    is the real import, run by the same interpreter and environment a read gets. It constructs
    nothing and requests nothing, so it needs no transport and no token.

    ⚠ Only the Source class, not the pipeline modules ``_VendoredRun.entities`` imports beside it
    (the logger, the cursor, the two ported helpers): the Source modules import the vendor's core on
    their own, and the check's promise is the spec's — *the class imports*.

    The job's config is ``{"sources": [name, …]}``. A **native** class that does not import ends the
    probe with a ``fatal`` outcome naming it and the error. An **experimental** one never ends the probe at all: its failure is yielded as
    ``{"kind": "import-failed", "source": name, "reason": …}`` and the loop moves on to the next
    name, because an experimental Source must never be able to take the whole boot down with it —
    ``vendored-worker-check.ts`` is what turns a yielded failure into *switched off*. A probe that
    yields nothing and ends ``done`` means every native class imported and no experimental one
    failed.
    """

    def __init__(self, job: JobRequest, services: WorkerServices) -> None:
        self._job = job

    def cursor_out(self) -> Any:
        return None

    async def entities(self) -> AsyncIterator[Any]:
        config = self._job.config if isinstance(self._job.config, dict) else {}
        for name in config.get("sources", []):
            row = VENDORED_SOURCES.get(name)
            if row is None:
                raise NamedFailure("fatal", f"{name}: not a vendored Source this worker has a class for")
            try:
                _import_source(row.module_name, row.class_name)
            except NamedFailure as failure:
                if row.experimental:
                    yield {"kind": "import-failed", "source": name, "reason": failure.reason}
                    continue
                raise NamedFailure("fatal", f"{name}: {failure.reason}") from failure


def _selection_probe_adapter(node_id: str) -> dict[str, Any]:
    """``"<kind>:<value>"`` — a stand-in for a real row's per-provider parsing.

    Raises (a bare ``ValueError``, whose message ``_build_node_selections`` never reads) for an id
    with no separator, which is the shape the adapter contract asks a row to refuse.
    """
    kind, sep, value = node_id.partition(":")
    if not sep:
        raise ValueError("no ':' separator")
    return {"source_node_id": node_id, "node_type": kind, "node_title": value, "node_metadata": {"value": value}}


class _SelectionProbeSource:
    """Not a provider's Source: the object whose ``generate_entities`` the probe's
    ``node_selections`` reach.

    No ``config_class`` and no ``cursor_class`` — several of the vendor's own Sources have neither —
    so nothing about `_VendoredRun` is special-cased to run this.
    """

    @classmethod
    async def create(cls, *, auth: Any, logger: Any, http_client: Any, config: Any) -> "_SelectionProbeSource":
        return cls()

    async def generate_entities(
        self, *, cursor: Any = None, files: Any = None, node_selections: Any = None
    ) -> AsyncIterator[Any]:
        # ⚠ Imported here, not at module scope, for the same reason every other fork import in this
        # file is: a machine with no checkout must still be able to import `vendored.py`.
        # The entity class is nested for the same reason — it is a real `BaseEntity` subclass, which
        # only a checkout can define.
        from pydantic import Field
        from airweave.platform.entities._airweave_field import AirweaveField
        from airweave.platform.entities._base import BaseEntity

        class _SelectionProbeEntity(BaseEntity):
            probe_id: str = AirweaveField(..., is_entity_id=True, description="Fixed: one entity per run.")
            probe_name: str = AirweaveField(..., is_name=True, description="Fixed, same reason.")
            picked: str = Field(default="null", description="JSON of the NodeSelectionData list received.")

        picked = [selection.model_dump(mode="json") for selection in node_selections] if node_selections else None
        yield _SelectionProbeEntity(
            probe_id="selection-probe", probe_name="selection-probe", breadcrumbs=[], picked=json.dumps(picked)
        )


class _SelectionProbeRun:
    """Drives the real ``_VendoredRun`` against ``_SelectionProbeSource``, with the probe's own
    adapter. What ``notion`` leans on is exercised here before its row exists:
    the same code builds ``NodeSelectionData`` from a job's ``selection``
    and hands it to ``generate_entities`` — on the real spawned worker, not a copy of the mechanism.
    """

    def __init__(self, job: JobRequest, services: WorkerServices) -> None:
        self._inner = _VendoredRun(
            VendoredSourceRow(__name__, "_SelectionProbeSource", adapter=_selection_probe_adapter), job, services
        )

    def cursor_out(self) -> Any:
        return self._inner.cursor_out()

    def entities(self) -> AsyncIterator[Any]:
        return self._inner.entities()


def _factory(row: VendoredSourceRow):
    def build(job: JobRequest, services: WorkerServices) -> _VendoredRun:
        return _VendoredRun(row, job, services)

    return build


class _DeferredFileProbeRun:
    """Exercise actual FileEntity stand-in calls without a provider download or local file."""
    def __init__(self, job: JobRequest, services: WorkerServices) -> None:
        pass

    def cursor_out(self) -> Any:
        return None

    async def entities(self) -> AsyncIterator[Any]:
        from airweave.platform.entities._base import FileEntity
        from airweave.platform.entities._airweave_field import AirweaveField
        from airweave.platform.entities.flagged_fields import populate_base_entity_fields_from_flags
        from ..deferred_files import DeferredFiles
        class ProbeFileEntity(FileEntity):
            provider_id: str = AirweaveField(..., is_entity_id=True)
            filename: str = AirweaveField(..., is_name=True)
        files = DeferredFiles("box")
        try:
            first = ProbeFileEntity(breadcrumbs=[], provider_id="one", filename="one.pdf", url="https://api.box.com/2.0/files/one/content", size=2, file_type="pdf")
            second = ProbeFileEntity(breadcrumbs=[], provider_id="two", filename="two.pdf", url="https://api.box.com/2.0/files/two/content", size=3, file_type="pdf")
            # Both IDs are still absent: association must use each live object, never that ID.
            assert first.entity_id is None and second.entity_id is None
            await files.download_from_url(entity=first, client=object(), auth=object(), logger=object())
            await files.download_from_url(entity=second, client=object(), auth=object(), logger=object())
            for entity in (second, first):
                populate_base_entity_fields_from_flags(entity)
                dump = entity.model_dump(mode="json")
                dump.pop("local_path", None)
                dump[MOAT8_SIDECAR_KEY] = {"entityType": type(entity).__name__, "fields": [], "file": files.take(entity)}
                yield dump
            try:
                await files.save_bytes(entity=first, content=b"binary")
            except NamedFailure:
                pass
            else:
                raise AssertionError("binary save_bytes must be refused")
        finally:
            files.close()


def _register_when_the_fork_is_here() -> None:
    """Put the fork on the path and register its Sources — or do nothing at all.

    ⚠ ``sys.path`` and not ``PYTHONPATH``: the channel sets ``PYTHONPATH`` to *this* package's root
    and one variable with two meanings is a variable somebody eventually gets wrong. Appended rather
    than inserted, so nothing in the fork can shadow ``moat8_source_worker`` itself.

    ⚠⚠ **A variable pointing at nothing registers nothing**. Until this ticket the
    variable's *presence* was the whole of the switch, so a worker told about a directory that does
    not exist still announced ``linear`` in its ``started`` frame — and the runtime's boot check,
    which reads exactly that list, would have passed against a machine with no fork on it. The names
    a worker announces have to mean *this worker can run these*, so the checkout is looked at rather
    than believed.

    What that costs is one ``isdir``; what it does **not** prove is that a Source class imports.
    That costs a real import, so a read pays it for its own
    Source only, and the boot check pays it once for every configured one (``_ImportProbeRun``).
    """
    backend = os.environ.get(FORK_BACKEND_ENV)
    if not backend or not os.path.isdir(os.path.join(backend, "airweave")):
        return
    if backend not in sys.path:
        sys.path.append(backend)
    for name, row in VENDORED_SOURCES.items():
        register(name, _factory(row))
    register(CLIENT_PROBE_SOURCE, _ClientProbeRun)
    register(TOKEN_PROBE_SOURCE, _TokenProbeRun)
    register(OUTCOME_PROBE_SOURCE, _OutcomeProbeRun)
    register(SSRF_PROBE_SOURCE, _SsrfProbeRun)
    register(IMPORT_PROBE_SOURCE, _ImportProbeRun)
    register(SELECTION_PROBE_SOURCE, _SelectionProbeRun)
    register("vendored.deferred-files-probe", _DeferredFileProbeRun)


_register_when_the_fork_is_here()
