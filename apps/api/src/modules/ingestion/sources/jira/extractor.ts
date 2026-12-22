import { Logger } from "@nestjs/common";
import type { Entity } from "../../entity.js";
import { providerObjectId } from "../../provider-object-id.js";
import { ObjectReadFailure, SourceReadAborted } from "../../source-outcome.js";
import type { CensusEntry, CensusExtractor, ExtractorContext, ObjectRef } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import { HttpResponseError } from "../../transport.js";
import { JIRA_SOURCE_TYPE, type JiraConfig } from "./config.js";
import { JiraIssueTooLarge, JiraReadRefused, JiraResponseUnreadable, jiraRetryAfterMs } from "./errors.js";
import { memoizedPerPass } from "./issue-memo.js";
import { JiraApi, type WirePage, type WireProject } from "./jira-api.js";
import { JiraObjectUnaddressable, jiraIssueSummary, jiraObjectId, parseJiraObjectId } from "./paths.js";
import { type JiraList, type WholeLists, isJiraInstant, overflowNeeded, projectJiraIssue, projectJiraProject } from "./projection.js";
import {
  JIRA_ISSUE_DATA_KIND,
  JIRA_ISSUE_KIND,
  JIRA_PROJECT_KIND,
  type JiraIssueKind,
  type JiraIssueRecord,
  type JiraProjectRaw,
  type JiraRaw,
  type JiraSite,
} from "./raw.js";
import { jiraIssueVersion, jiraProjectVersion } from "./version.js";

/**
 * **The Extractor: the census and the one-object fetch**. It never retries,
 * never renews and never decides a Connection is broken; a `429` inside the census is the one thing it
 * waits out, in place (trap 11).
 *
 * `census` is **never an empty iterator for a refusal**. `fetchObject` wraps whatever one object does in
 * `ObjectReadFailure`; a Connection that cannot say whose folder this is, and a cancelled read, are not
 * about one object and stay unwrapped, as does the lookup of the grant's sites.
 */

const logger = new Logger("JiraExtractor");

export const MAX_PROJECTS_PER_LISTING = 100;
export const RECHECK_ALL_MAX = 100;
export const RECHECK_SAMPLE = 30;
export const MAX_OVERFLOW_PAGES = 50;
/** Pages of one listing in a row that name no issue the walk has not met: past it the provider cannot end, and the census throws. */
export const MAX_IDLE_LISTING_PAGES = 20;

const STORED_PAGE = 1_024;
/** A `429` in the census: wait `Retry-After` (30 s if it says nothing, 5 min at most), five times a page [trap 11]. */
const DEFAULT_THROTTLE_WAIT_MS = 30_000;
const MAX_THROTTLE_WAIT_MS = 300_000;
const MAX_THROTTLE_WAITS = 5;
/** ponytail: sites by Connection for ten minutes in-process; a per-pass handoff from the census if the port grows one. */
const SITES_TTL_MS = 600_000;

/** What one issue costs once and both kinds then share. */
interface LoadedIssue {
  readonly site: JiraSite;
  readonly record: JiraIssueRecord;
}

type SitesByConnection = Map<string, { readonly at: number; readonly sites: readonly JiraSite[] }>;

interface Pick {
  readonly whole: ReadonlySet<string>;
  readonly projects: ReadonlyMap<string, ReadonlySet<string>>;
}

/** One site as the census read it: the projects the pick keeps and the issue ids its one listing named. */
interface SitePass {
  readonly site: JiraSite;
  readonly projectIds: ReadonlySet<string>;
  readonly listed: ReadonlySet<string>;
  /** `project/search` named no project at all on this site (before the pick narrowed it). */
  readonly projectless: boolean;
}

/** `<cloudId>` is a site, `<cloudId>/<projectId>` one project; empty is everything. */
function pickOf(selection: readonly string[]): Pick {
  const whole = new Set<string>();
  const projects = new Map<string, Set<string>>();
  for (const entry of selection) {
    const [cloudId = "", projectId] = entry.split("/");
    if (projectId === undefined) whole.add(cloudId);
    else projects.set(cloudId, (projects.get(cloudId) ?? new Set()).add(projectId));
  }
  return { whole, projects };
}

const addressable = (cloudId: string, id: string): string | undefined => {
  try {
    return jiraObjectId(cloudId, id);
  } catch {
    return undefined;
  }
};

class JiraRead {
  readonly #session: SourceSession;
  readonly #context: ExtractorContext<JiraConfig>;
  readonly #sites: SitesByConnection;
  readonly #api: JiraApi;
  readonly #pick: Pick;

  constructor(session: SourceSession, context: ExtractorContext<JiraConfig>, sites: SitesByConnection) {
    this.#session = session;
    this.#context = context;
    this.#sites = sites;
    this.#api = new JiraApi(session);
    this.#pick = pickOf(context.config.selection);
  }

  // ── The census ─────────────────────────────────────────────────────────────────────────────────

  async census(): Promise<AsyncIterable<CensusEntry>> {
    // Without the stored ids the re-check cannot run, and a census without it may delete a live issue.
    const storedFilePage = this.#context.storedFilePage;
    if (storedFilePage === undefined) throw new JiraReadRefused("the Manifest's stored ids are not available to the census");

    const granted = await this.#waiting(() => this.#api.accessibleResources());
    // A grant that lost every site is a reconnect, not an instruction to empty the Connection.
    if (granted.length === 0) throw new JiraReadRefused("Atlassian lists no site for this grant — reconnect Jira");
    this.#sites.set(this.#session.connectionId, { at: Date.now(), sites: granted });

    const sites = this.#sitesOfThePass(granted);
    const entries = new Map<string, CensusEntry>();
    const pass: SitePass[] = [];

    for (const site of sites) {
      const { projects, onSite } = await this.#projectsOf(site);
      const projectIds = new Set<string>();
      for (const project of projects) {
        const sourceObjectId = addressable(site.cloudId, project.id);
        if (sourceObjectId === undefined) {
          this.#session.markIncomplete("a Jira project has no usable id — it cannot be addressed");
          continue;
        }
        projectIds.add(project.id);
        entries.set(`${JIRA_PROJECT_KIND}:${sourceObjectId}`, {
          sourceObjectId,
          kind: JIRA_PROJECT_KIND,
          version: jiraProjectVersion({
            name: project.name,
            key: project.key,
            description: project.description,
            leadAccountId: project.lead?.accountId ?? null,
            siteName: site.name,
          }),
        });
      }
      const listed = await this.#listIssues(site, [...projectIds], entries);
      pass.push({ site, projectIds, listed, projectless: onSite === 0 });
    }

    await this.#recheckStored(storedFilePage, pass, entries);
    return (async function* (): AsyncGenerator<CensusEntry, void> {
      yield* entries.values();
    })();
  }

  /** The grant's sites, narrowed to the pick; a picked site the grant no longer names fails the read. */
  #sitesOfThePass(granted: readonly JiraSite[]): readonly JiraSite[] {
    const { whole, projects } = this.#pick;
    const picked = new Set([...whole, ...projects.keys()]);
    if (picked.size === 0) return granted;
    const reachable = new Set(granted.map((site) => site.cloudId));
    if ([...picked].some((cloudId) => !reachable.has(cloudId))) {
      throw new JiraReadRefused("a Jira site you picked is no longer reachable with this grant — reconnect Jira or change what you picked");
    }
    return granted.filter((site) => picked.has(site.cloudId));
  }

  /** Every project of a site that the pick keeps; a picked project that is gone is skipped and logged. */
  async #projectsOf(site: JiraSite): Promise<{ readonly projects: readonly JiraProjectRaw["project"][]; readonly onSite: number }> {
    const found: WireProject[] = [];
    for (let startAt = 0; ; ) {
      const page = await this.#waiting(() => this.#api.projectsPage(site.cloudId, startAt));
      found.push(...page.values);
      if (page.isLast) break;
      if (page.values.length === 0) throw new JiraResponseUnreadable("the project list");
      startAt += page.values.length;
    }
    const { whole, projects } = this.#pick;
    const wanted = whole.has(site.cloudId) ? undefined : projects.get(site.cloudId);
    const listed = found.filter((project) => wanted === undefined || (typeof project.id === "string" && wanted.has(project.id)));
    if (wanted !== undefined) {
      const present = new Set(found.map((project) => project.id));
      for (const projectId of wanted) {
        if (!present.has(projectId)) logger.warn(`connection ${this.#session.connectionId}: picked Jira project ${JSON.stringify(projectId)} is gone or archived; its issues leave`);
      }
    }
    const kept = listed.flatMap((project) => {
      try {
        return [projectJiraProject(project)];
      } catch {
        this.#session.markIncomplete("a Jira project has no id, key or name — it cannot be addressed");
        return [];
      }
    });
    return { projects: kept, onSite: found.length };
  }

  /**
   * **One listing per site** over every picked project: an issue moved between two picked
   * projects stays in the result set under whichever holds it. Returns the ids it named.
   */
  async #listIssues(site: JiraSite, projectIds: readonly string[], entries: Map<string, CensusEntry>): Promise<ReadonlySet<string>> {
    const named = new Map<string, { readonly key: string; readonly updated: string }>();
    for (let from = 0; from < projectIds.length; from += MAX_PROJECTS_PER_LISTING) {
      const chunk = projectIds.slice(from, from + MAX_PROJECTS_PER_LISTING);
      const used = new Set<string>();
      let idle = 0;
      for (let token: string | undefined; ; ) {
        const page = await this.#waiting(() => this.#api.issueIdsPage(site.cloudId, chunk, token));
        const met = named.size;
        for (const listed of page.issues) {
          const { id, key, updated } = listed;
          if (typeof id !== "string" || addressable(site.cloudId, id) === undefined || typeof key !== "string" || key === "" || !isJiraInstant(updated)) {
            this.#session.markIncomplete("a Jira issue listing carried an issue with no usable id, key or date — it cannot be addressed");
            continue;
          }
          // A chunked listing can name an issue twice; the newer `updated` stands.
          const before = named.get(id);
          if (before === undefined || Date.parse(updated) > Date.parse(before.updated)) named.set(id, { key, updated });
        }
        if (page.isLast === true) break;
        // The OpenAPI omits the token only on the last page: neither is never an honest ending.
        if (page.nextPageToken === undefined || used.has(page.nextPageToken)) {
          throw new JiraReadRefused("a Jira issue listing page ended without isLast or a fresh page token — it cannot prove what is absent");
        }
        used.add(page.nextPageToken);
        token = page.nextPageToken;
        // An empty page with a fresh token is allowed, but a provider that answers one for ever never repeats a token.
        idle = named.size === met ? idle + 1 : 0;
        if (idle >= MAX_IDLE_LISTING_PAGES) {
          throw new JiraReadRefused("a Jira issue listing keeps answering pages that name nothing new — it cannot prove what is absent");
        }
      }
    }
    for (const [id, { key, updated }] of named) this.#nameIssue(entries, site, id, key, updated);
    return new Set(named.keys());
  }

  #nameIssue(entries: Map<string, CensusEntry>, site: JiraSite, id: string, key: string, updated: string): void {
    const sourceObjectId = jiraObjectId(site.cloudId, id);
    const version = jiraIssueVersion(updated, key, site.name);
    for (const kind of [JIRA_ISSUE_KIND, JIRA_ISSUE_DATA_KIND]) {
      entries.set(`${kind}:${sourceObjectId}`, { sourceObjectId, kind, version });
    }
  }

  /**
   * **Stored issues the listing did not name are asked by id**: the index is eventually
   * consistent, a chunked listing has seams, and an issue moved in from outside the pick can fall in a
   * gap. The stored ids come from `storedFilePage` — `storedVersions` drops the rows a vendored Source
   * left without a version, which are the very rows a move would delete.
   */
  async #recheckStored(
    storedFilePage: NonNullable<ExtractorContext<JiraConfig>["storedFilePage"]>,
    pass: readonly SitePass[],
    entries: Map<string, CensusEntry>,
  ): Promise<void> {
    const absent: { readonly one: SitePass; readonly id: string; readonly objectId: string }[] = [];
    for (const one of pass) {
      const prefix = `${one.site.cloudId}:`;
      const stored = new Set<string>();
      for (let after: string | undefined; ; ) {
        const page = await storedFilePage({ prefix, kinds: [JIRA_ISSUE_KIND, JIRA_ISSUE_DATA_KIND], limit: STORED_PAGE, ...(after === undefined ? {} : { after }) });
        for (const file of page.files) stored.add(file.sourceObjectId);
        if (page.next === undefined) break;
        after = page.next;
      }
      // A site that lists no project while its issues are stored is a listing glitch before it is an emptied site:
      // the re-check would call every one of them "outside the pick". Name nothing, delete nothing this pass.
      if (one.projectless && stored.size > 0) {
        this.#session.markIncomplete("Jira listed no project on a site that still has stored issues — this pass deletes nothing");
        continue;
      }
      for (const objectId of stored) {
        const id = parseJiraObjectId(objectId)?.id;
        if (id !== undefined && !one.listed.has(id)) absent.push({ one, id, objectId });
      }
    }
    if (absent.length === 0) return;
    absent.sort((a, b) => (a.objectId < b.objectId ? -1 : 1));

    // Few: ask them all. Many: a project was deselected or deleted, or the listing is wrong — ask a
    // sample spread over the sorted ids; the rest are not asked and go if the sample says so.
    const asked =
      absent.length <= RECHECK_ALL_MAX
        ? absent
        : Array.from({ length: RECHECK_SAMPLE }, (_, i) => absent[Math.floor((i * absent.length) / RECHECK_SAMPLE)] as (typeof absent)[number]);
    let alive = 0;
    for (const { one, id } of asked) {
      const head = await this.#waiting(() => this.#api.issueHead(one.site.cloudId, id));
      // Gone (`404`) or in a project outside the pick: it left, and its rows go.
      if (head === undefined || !one.projectIds.has(head.projectId)) continue;
      if (!isJiraInstant(head.updated)) {
        this.#session.markIncomplete("a stored Jira issue answered with no usable date — it cannot be versioned");
        continue;
      }
      alive += 1;
      this.#nameIssue(entries, one.site, id, head.key, head.updated);
    }
    if (absent.length > RECHECK_ALL_MAX && alive > 0) {
      this.#session.markIncomplete("a sampled Jira issue is still in the pick although the listing missed it — this pass deletes nothing");
    }
  }

  // ── One object ─────────────────────────────────────────────────────────────────────────────────

  async one(ref: ObjectRef): Promise<Entity<JiraRaw>> {
    const { pathName, providerAccountId } = this.#context;
    // A made-up path segment costs a person's folder layout permanently; a refused read costs a pulse.
    if (pathName === null || pathName === "") throw new JiraReadRefused(`connection ${this.#context.connectionId} has no folder name`);
    if (providerAccountId === undefined || providerAccountId === "") throw new JiraReadRefused(`connection ${this.#context.connectionId} has no provider account`);
    const subject = `the Jira object ${ref.sourceObjectId}`;
    const address = parseJiraObjectId(ref.sourceObjectId);
    if (address === undefined) throw new ObjectReadFailure(new JiraObjectUnaddressable(`${ref.sourceObjectId} is not <cloudId>:<id>`), subject);
    // The grant's site list is not this object's: wrapped, its 403 or 5xx becomes one skip per object and a `completed` read (trap 2).
    const site = await this.#site(address.cloudId);
    try {
      const stableId = providerObjectId(jiraObjectId(address.cloudId, address.id));
      const base = { stableId, sourceType: JIRA_SOURCE_TYPE, breadcrumbs: [], body: undefined } as const;

      if (ref.kind === JIRA_PROJECT_KIND) {
        const project = projectJiraProject(await this.#proven(address.cloudId, () => this.#api.project(address.cloudId, address.id)));
        const raw: JiraRaw = { kind: JIRA_PROJECT_KIND, account: providerAccountId, connectionName: pathName, site, project };
        return { ...base, title: `${project.key} ${project.name}`, kind: ref.kind, contentAt: undefined, sourceUrl: `${site.url}/projects/${project.key}`, raw };
      }
      if (ref.kind !== JIRA_ISSUE_KIND && ref.kind !== JIRA_ISSUE_DATA_KIND) throw new JiraObjectUnaddressable(`${ref.kind} is not a Jira kind`);

      const { record } = await memoizedPerPass(this.#session, ref.sourceObjectId, ref.kind, () => this.#loadIssue(site, address.id));
      const kind: JiraIssueKind = ref.kind;
      const raw: JiraRaw = { kind, account: providerAccountId, connectionName: pathName, site, issue: record };
      return {
        ...base,
        title: `${record.key} ${jiraIssueSummary({ issue: record })}`,
        kind,
        contentAt: new Date(record.updated),
        sourceUrl: record.url,
        raw,
      };
    } catch (error) {
      if (error instanceof SourceReadAborted) throw error;
      throw new ObjectReadFailure(error, subject);
    }
  }

  /** The whole issue, once for both kinds: the `GET`, the overflow lists, the checks. */
  #loadIssue(site: JiraSite, issueId: string): Promise<LoadedIssue> {
    return this.#proven(site.cloudId, async () => {
      const wire = await this.#api.issue(site.cloudId, issueId);
      // Completeness is checked here, before any overflow request.
      const whole: Partial<Record<JiraList, { readonly items: readonly unknown[] }>> = {};
      for (const list of overflowNeeded(wire)) whole[list] = { items: await this.#readWhole(list, site.cloudId, issueId) };
      return { site, record: projectJiraIssue(wire, whole as WholeLists, site) };
    });
  }

  /**
   * A list from its own endpoint, **from `startAt=0`** and whole: the embedded `changelog` is
   * newest first and `/changelog` oldest first, so continuing at the embedded length would skip the
   * oldest entries. One rule for all three lists. Any failed page fails the object.
   */
  async #readWhole(list: JiraList, cloudId: string, issueId: string): Promise<readonly unknown[]> {
    const pageOf: Record<JiraList, (startAt: number) => Promise<WirePage<unknown>>> = {
      comments: (startAt) => this.#api.commentsPage(cloudId, issueId, startAt),
      worklogs: (startAt) => this.#api.worklogsPage(cloudId, issueId, startAt),
      histories: (startAt) => this.#api.changelogPage(cloudId, issueId, startAt),
    };
    const items: unknown[] = [];
    for (let pages = 0, startAt = 0; ; pages += 1) {
      if (pages >= MAX_OVERFLOW_PAGES) throw new JiraIssueTooLarge(list);
      const read = await this.#cancellable(() => pageOf[list](startAt));
      items.push(...read.items);
      if (read.isLast || read.items.length === 0) return items;
      startAt += read.items.length;
    }
  }

  /**
   * **A `403` on one object is proved to be that object's** (trap 2): `/myself` on the site. It answers —
   * Jira refused this object to this grant, and the `403` stands for the classifier (`forbidden`, skip).
   * It does not — that error is thrown instead, so a dead token is still `credentialStale` and a
   * throttle still `throttled`; a `403` on `/myself` itself is the site's, not the object's, and `fatal`.
   */
  async #proven<T>(cloudId: string, call: () => Promise<T>): Promise<T> {
    try {
      return await this.#cancellable(call);
    } catch (first) {
      if (!(first instanceof HttpResponseError) || first.response.status !== 403) throw first;
      try {
        await this.#cancellable(() => this.#api.myself(cloudId));
      } catch (second) {
        if (second instanceof HttpResponseError && second.response.status === 403) {
          throw new JiraReadRefused("Jira refuses this grant on the site (403 on /myself)");
        }
        throw second;
      }
      throw first;
    }
  }

  /** The site named by a ref: from the ten-minute memory, else from `accessible-resources`. */
  async #site(cloudId: string): Promise<JiraSite> {
    const remembered = this.#sites.get(this.#session.connectionId);
    const fresh = remembered !== undefined && Date.now() - remembered.at < SITES_TTL_MS ? remembered.sites : undefined;
    let site = fresh?.find((one) => one.cloudId === cloudId);
    if (site === undefined) {
      let sites: readonly JiraSite[];
      try {
        sites = await this.#cancellable(() => this.#api.accessibleResources());
      } catch (error) {
        // `forbidden` skips one object in the runtime; a grant Jira refuses outright is the read's, and `fatal` is never isolated.
        if (error instanceof HttpResponseError && error.response.status === 403) {
          throw new JiraReadRefused("Jira refuses this grant (403 on accessible-resources)");
        }
        throw error;
      }
      this.#sites.set(this.#session.connectionId, { at: Date.now(), sites });
      site = sites.find((one) => one.cloudId === cloudId);
    }
    // Read-wide on purpose: a site that vanished mid-pass deletes nothing; the next census decides.
    if (site === undefined) throw new JiraReadRefused(`the Jira site ${cloudId} is no longer reachable with this grant`);
    return site;
  }

  // ── Waiting and cancelling ─────────────────────────────────────────────────────────────────────

  /** A census call: a `429` is waited out and the same page asked again, up to five times [trap 11]. */
  async #waiting<T>(call: () => Promise<T>): Promise<T> {
    for (let waits = 0; ; waits += 1) {
      try {
        return await this.#cancellable(call);
      } catch (error) {
        if (!(error instanceof HttpResponseError) || error.response.status !== 429 || waits >= MAX_THROTTLE_WAITS) throw error;
        const wait = Math.min(jiraRetryAfterMs(error.response.headers) ?? DEFAULT_THROTTLE_WAIT_MS, MAX_THROTTLE_WAIT_MS);
        await this.#pause(wait);
      }
    }
  }

  /** One provider call inside a read that may be cancelled. */
  async #cancellable<T>(call: () => Promise<T>): Promise<T> {
    this.#stopIfCancelled();
    try {
      return await call();
    } catch (error) {
      this.#stopIfCancelled();
      throw error;
    }
  }

  async #pause(ms: number): Promise<void> {
    const { signal } = this.#session;
    await new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener("abort", done, { once: true });
    });
    this.#stopIfCancelled();
  }

  #stopIfCancelled(): void {
    if (this.#session.signal.aborted) throw new SourceReadAborted({ kind: "fatal", reason: "the read was cancelled while reading Jira" });
  }
}

export function jiraExtractor(): CensusExtractor<JiraConfig, JiraRaw> {
  const sites: SitesByConnection = new Map();
  return {
    census: (session, context) => new JiraRead(session, context, sites).census(),
    fetchObject: (session, context, ref) => new JiraRead(session, context, sites).one(ref),
  };
}
