/**
 * **The request budget, keyed by `(quota, account)`, and declared per API host. *a real interface with a narrow
 * implementation*. See `RequestBudgetDeclarations` for what a key is now and
 * `budgetForRequest` for how one is chosen.
 *
 * ## Why it is the runtime's and not a Source's
 *
 * Two Sources could draw on one quota — nothing about a provider's own metering promises they
 * never will, and a helper called from inside one Source cannot know what the other has already
 * spent. That is not a tidiness argument. The key is therefore the *quota* and the *Account*, never
 * the Source.
 *
 * ## ⚠ Two facts this file asserted.
 *
 * It said *"the four Google Sources draw on one 6 000-units-per-minute per-user quota"*, and
 * `google:<vault>` was one bucket for all of them. Both halves are false:
 *
 * - **6 000/minute is Gmail's number**, not a Google-wide one. Drive's is **325 000 quota units**
 *   per user per minute; the Sheets API's is **60 requests** per user per minute.
 * - **Google's quotas are per-API, not shared.** A Gmail crawl cannot exhaust Drive's allowance and
 *   never could, so one bucket made a fast API wait for a slow one — safe, and wrong in the
 *   direction that costs a user their sync.
 *
 * And one declaration could not express it anyway: the **Drive Source alone** calls two APIs whose
 * ceilings differ by 5 400× in incompatible currencies (units versus requests). So the `budget`
 * slot is a **map from API host to a declaration**, the transport spends against the host it is
 * about to call, and the bucket the spend lands in is named by the declaration's `quota` — because
 * a host does not name a quota on its own: `www.googleapis.com` serves Drive *and* Calendar, which
 * are metered separately, while one quota can sit behind two hostnames.
 *
 * ## What is built, and which implementation is in force
 *
 * **Built**: the key, the interface, the declarations a plugin supplies, and `pause` — the reaction
 * `throttled` needs, which pauses the *whole bucket* rather than the one call that hit the limit.
 *
 * ⚠ **The bucket is shared across processes, and the in-heap one
 * is development's.** The framing this comment used to carry — *"honest for a single api process and
 * wrong for two"* — named the wrong hazard, and the wrong hazard let a shipped defect read as a
 * latent one. `openSession` is public and has **two callers outside a read**: `providerAccount` at
 * the OAuth callback (`connections/oauth-flow.service.ts`) and `browse`
 * (`connections/connect.service.ts`). Both run in the **api** process, both build a
 * `BudgetedHttpTransport`, and both spend against the same key the **worker** spends against. One API process
 * and one worker are enough to create **two
 * heaps holding two buckets for one Google account**, with no replica multiplication at all. A
 * second `worker` replica was never needed to over-spend; it only made it worse.
 *
 * `RedisRequestBudget` (`redis-request-budget.ts`) is therefore the binding whenever `REDIS_URL` is
 * configured — which is *always* outside development, since `platform/config` already requires it
 * [`config.schema.ts`, `REQUIRED_OUTSIDE_DEVELOPMENT`]. It is a rebind of `REQUEST_BUDGET` and not
 * an edit to any caller, exactly as this file promised. `InMemoryRequestBudget` stays because a
 * development boot with no Redis has to keep working, and because a test that drives refill without
 * sleeping is the only way an assertion about a rate is worth making.
 *
 * ## Three numbers pace a read, and this file holds one of them
 *
 * `spend` bounds an **average**: it waits until `costPerCall` units are available, debits them and
 * returns, and it counts nothing that is *in flight*. Gmail meters simultaneity as well — a per-user
 * *concurrent* request limit whose number is published nowhere and whose breach is a `429`
 * — so a semaphore on the same `(quota, account)` key sits in
 * `BudgetedHttpTransport.send` beside the spend, and a read's *extent* is bounded by
 * `BODY_FETCH_BUDGET_MS` in the runtime. One key, three bounds, none of which subsumes another.
 */

import { PROVIDER_CONCURRENCY } from "./bounded-concurrency.js";

/** The numbers a plugin declares for **one API**. One entry in the `budget` slot's map. */
export interface RequestBudgetDeclaration {
  /**
   * Which quota this spend comes out of — the half of the bucket key that makes a shared quota
   * shared. For Google it names the **API** (`google-drive`, `google-sheets`) and never the vendor,
   * because Google meters per API; for Jira it is `atlassian`, whose quota is per site.
   *
   * It is separate from the map's host key on purpose, in both directions: two hosts can spend from
   * one quota (declare the same `quota` twice), and one host can serve two quotas
   * (`www.googleapis.com` is Drive's and Calendar's), which no key derived from the host could say.
   */
  readonly quota: string;
  /** Quota owner; omitted preserves the provider account used by existing Sources. */
  readonly subject?: "providerAccount" | "credentialOwner";
  /** Burst size, in that API's own units — quota units for Drive, whole requests for Sheets. */
  readonly capacity: number;
  /** Units returned per minute. */
  readonly refillPerMinute: number;
  /**
   * What one call costs. A provider that prices per method gets one pessimistic number here rather
   * than an interface change: over-declaring under-spends the budget and never over-spends it.
   */
  readonly costPerCall: number;
  /**
   * **How many of this lane's calls may be in flight at once** — an integer in
   * `1..PROVIDER_CONCURRENCY`, and omitted means `PROVIDER_CONCURRENCY`.
   * Read it through `maxInFlightOf`, which applies the default.
   *
   * It can only **lower** simultaneity, which is why a plugin may declare it when it may not declare
   * its concurrency: a lane that goes one at a time cannot unpace itself. It exists because the bucket
   * refills continuously, so `capacity` bounds bursts and not speed, and the boot tooth
   * `capacity ≥ maxInFlight × costPerCall` would otherwise demand four calls' worth of burst from a
   * lane — Fathom's heavy endpoints, ten a minute per token — that is meant to hold one.
   *
   * The semaphore it sizes is keyed `(quota, account)`, so **every lane on one quota must declare the
   * same value**; `SourceRegistry` refuses a disagreement at boot, across plugins as well as within one.
   * A lane below the default takes its slot before it spends (`BudgetedHttpTransport.send`), so a call
   * lands when its token is spent and a provider window sees at most `capacity + refillPerMinute`.
   */
  readonly maxInFlight?: number;
  /**
   * **A second bucket on the same quota, shared by every account** — for a provider that meters the
   * whole OAuth project as well as each user in it. Sheets is the case: 60 read requests a minute per
   * user *and* 300 per project, and a bucket keyed per account paces only the first, so seven people
   * reading spreadsheets at once exhaust the second.
   *
   * Every call spends from both, the account's bucket first, so a call parked on its own account's
   * limit holds no project token while it waits. It lives at `(quota, PROJECT_BUDGET_ACCOUNT)` and
   * the boot checks it exactly as they check the lane itself.
   */
  readonly project?: { readonly capacity: number; readonly refillPerMinute: number };
}

/** The verified identity for reads, or explicit pre-identity admission for probes. */
export type BudgetIdentity =
  | { readonly kind: "identified"; readonly providerAccount: string; readonly credentialOwner: string | null }
  | { readonly kind: "discovery"; readonly connectionId: string };

/** One resolver for rate spending, process-local concurrency and throttle pauses. */
export function budgetSubjectOf(declaration: RequestBudgetDeclaration, identity: BudgetIdentity): string {
  if (identity.kind === "discovery") return connectionScopedBudgetAccount(identity.connectionId);
  const subject = declaration.subject ?? "providerAccount";
  const value = identity[subject];
  if (typeof value !== "string" || value.trim() === "") throw new BudgetIdentityUnavailable(subject);
  return value;
}

export class BudgetIdentityUnavailable extends Error {
  constructor(subject: string) {
    super(`the ${subject} request budget requires a verified provider identity before HTTP`);
    this.name = "BudgetIdentityUnavailable";
  }
}

/**
 * **The account half of a {@link RequestBudgetDeclaration.project} bucket's key.** No `@`, so it can
 * never be a provider's account identity.
 */
export const PROJECT_BUDGET_ACCOUNT = "*project*";

/** A lane's project-wide bucket as a declaration of its own, or `undefined` when it declares none. */
export function projectDeclarationOf(declaration: RequestBudgetDeclaration): RequestBudgetDeclaration | undefined {
  if (declaration.project === undefined) return undefined;
  const { project, ...lane } = declaration;
  return { ...lane, ...project };
}

/**
 * **A declaration's `maxInFlight`, with its default applied** — the number both the boot tooth and
 * the transport's semaphore read, so the two cannot disagree about what an omission means.
 */
export function maxInFlightOf(declaration: RequestBudgetDeclaration): number {
  return declaration.maxInFlight ?? PROVIDER_CONCURRENCY;
}

/**
 * **The `budget` slot** — one declaration per **lane**, and the transport spends against the lane the
 * request it is about to make falls into.
 *
 * A key is `host` or `` `host/<path prefix>` ``. It was a host alone until a provider arrived that
 * meters **per method** on one hostname: Slack's `conversations.replies` and `conversations.history`
 * are independent buckets on `slack.com`, and roughly 100 000 replies calls against roughly 1 000
 * history calls means the throttle we earn is overwhelmingly a replies throttle — which, under one
 * bucket, stops the census from listing, and *a census that cannot list earns no deletion permit*.
 *
 * **The declaration type did not change and the plugins shipped before it are untouched**: `quota`
 * already named the bucket, and only the key was pretending to be a host.
 *
 * `SourceRegistry.register` refuses a map that does not agree with `apiHosts` in either direction —
 * on the **host half** of each key, plus a bare-host key for every host it may reach — so a host
 * with no budget is a boot failure rather than a read that throws at its first request.
 */
export type RequestBudgetDeclarations = Readonly<Record<string, RequestBudgetDeclaration>>;

/** A budget key taken apart: the host it meters and the path prefix that narrows it, if any. */
export interface BudgetKeyParts {
  /** **Lowercased**, because a URL's host is case-insensitive and a plugin's map key is typed by hand. */
  readonly host: string;
  /**
   * `""` for a bare host — the zero-length prefix, which matches every path — otherwise a
   * `/`-leading prefix compared **case-sensitively**, because a URL's path is.
   */
  readonly path: string;
}

/**
 * Takes a budget key apart, or answers `undefined` for one that is neither a host nor a host with a
 * path. **A boot tooth refuses the `undefined` case**; this function is total so
 * that the lookup below can be, and so the tooth and the lookup read the same key the same way.
 */
export function parseBudgetKey(key: string): BudgetKeyParts | undefined {
  const slash = key.indexOf("/");
  const host = slash === -1 ? key : key.slice(0, slash);
  const path = slash === -1 ? "" : key.slice(slash);
  if (!isHost(host)) return undefined;
  // A prefix has to be whole segments to *be* one, and it may not carry the two things matching
  // never looks at: a query and a fragment. `/api/` and `//api` are refused rather than trimmed —
  // the key is what an author reads back, and a key that is silently repaired is a key nobody checks.
  if (path !== "" && path.slice(1).split("/").some((segment) => segment === "")) return undefined;
  if (path.includes("?") || path.includes("#")) return undefined;
  return { host: host.toLowerCase(), path };
}

/** `https://` and a host is the shortest URL there is; anything the parser moves is not a bare host. */
function isHost(candidate: string): boolean {
  if (candidate === "") return false;
  try {
    return new URL(`https://${candidate}`).host === candidate.toLowerCase();
  } catch {
    return false;
  }
}

/**
 * **Which lane a request spends from** — the declaration whose key is the longest whole-segment path
 * prefix of the URL's pathname, on a host half that matches case-insensitively.
 *
 * Matching is on the **pathname only**: never the query, never the body. A method named in a query
 * parameter would be a provider we have not met, and reading a body here would make the lane depend
 * on something the transport is not allowed to look at.
 *
 * ⚠ **The bare host is the catch-all, and it must stay the *pessimistic* lane, because it is where
 * every typo lands.** A mis-spelled prefix cannot fail a boot — nothing at registration can know
 * which paths a Source will actually call — so it simply never matches, and every call that was
 * meant for it is priced at the bare host instead. That is only safe while the bare host is the
 * slowest declaration on its host, which is why the shipped Slack table sizes it at the unmeasured
 * Tier 2 rate rather than at the rate of the method it most often stands in for.
 */
export function budgetForRequest(
  declarations: RequestBudgetDeclarations,
  url: string,
): RequestBudgetDeclaration | undefined {
  const destination = destinationOfUrl(url);
  let best: { readonly declaration: RequestBudgetDeclaration; readonly length: number } | undefined;
  for (const [key, declaration] of Object.entries(declarations)) {
    const parts = parseBudgetKey(key);
    // Unparseable is a boot failure, so this arm is unreachable through a registered plugin. It is
    // a `continue` and not a throw because a lookup is not the place a malformed declaration is
    // reported — and because falling through to the bare host is the safe direction.
    if (!parts) continue;
    if (parts.host !== destination.host) continue;
    if (!isSegmentPrefix(parts.path, destination.pathname)) continue;
    if (best === undefined || parts.path.length > best.length) best = { declaration, length: parts.path.length };
  }
  return best?.declaration;
}

/** Whole segments, so `/api/users.list` does not claim `/api/users.listSomethingElse`. */
function isSegmentPrefix(prefix: string, pathname: string): boolean {
  if (prefix === "") return true;
  if (!pathname.startsWith(prefix)) return false;
  const next = pathname.charAt(prefix.length);
  return next === "" || next === "/";
}

/** The two halves of a URL a lane is chosen by. Everything else about the request is deliberately not read. */
export interface RequestDestination {
  /** Lowercased, to be compared with a key's host half. */
  readonly host: string;
  readonly pathname: string;
}

/**
 * The destination of an absolute URL, or the string itself as a host when it will not parse — which
 * the transport's allowlist then refuses.
 */
export function destinationOfUrl(url: string): RequestDestination {
  try {
    const parsed = new URL(url);
    return { host: parsed.host.toLowerCase(), pathname: parsed.pathname };
  } catch {
    return { host: url, pathname: "" };
  }
}

/** How a destination is named in an error and a log line: what a plugin author has to compare with a key. */
export function destinationLabel(destination: RequestDestination): string {
  return `${destination.host}${destination.pathname}`;
}

/**
 * The one declaration a `directConn` Source has — it reaches a database rather than a URL, so there
 * is no host to look one up by. `SourceRegistry` refuses any other count at boot, which is what
 * makes this total rather than hopeful.
 */
export function soleBudget(declarations: RequestBudgetDeclarations): RequestBudgetDeclaration {
  const only = Object.values(declarations)[0];
  if (!only || Object.keys(declarations).length !== 1) {
    throw new BudgetNotDeclared("(a database, which has no host)", Object.keys(declarations));
  }
  return only;
}

/** Thrown before a call is made, when its destination is on no budget the plugin declared. */
export class BudgetNotDeclared extends Error {
  constructor(destination: string, declared: readonly string[]) {
    super(
      `no request budget covers ${destination}: the Source declares ${declared.join(", ") || "(none)"} — ` +
        "a call whose quota the runtime cannot name is a call it will not make",
    );
    this.name = "BudgetNotDeclared";
  }
}

/**
 * The other half of the key: **the provider's own account identity, never the Vault**.
 *
 * It was `vaultId`, on the reasoning *"a Vault is one Account "*. That is true and it is
 * the wrong identity: **Google meters per user**, and a Vault coincides with a Google user only
 * while one Google account is never connected to two Vaults — which this product does not promise
 * and deliberately will not enforce. Sign-in is Google-only, so a
 * second Vault is a second sign-in, and one person connecting one work mailbox to a work Account and
 * a personal Account is the ordinary case rather than the adversarial one. Keyed by Vault, those two
 * Vaults held **two independent buckets over one real allowance** and each read was invisible to the
 * other's pacing.
 *
 * The value is `connections.provider_account_id` — the lowercased primary email every Google plugin
 * already answers from its `providerAccount` slot (`source-plugin.ts`), stored on a column that
 * already exists with a `(vault_id, source_type, provider_account_id)` unique index over it. **No
 * migration and no wire change**: this is a change of which existing column is read.
 *
 * Two consequences, stated rather than discovered:
 *
 * - Two Vaults reading one Google account now share one bucket, **as Google does**.
 * - Two Gmail Connections in one Vault for *different* mailboxes now correctly get **two** buckets
 *   instead of one — the safe-but-wasteful direction is fixed as a side effect.
 *
 * The `quota` half keeps the key unambiguous across providers with no third component:
 * `google-gmail:me@example.com` and `atlassian:me@example.com` are already distinct.
 */
export interface BudgetKey {
  readonly quota: string;
  readonly providerAccountId: string;
}

export function budgetKeyOf(key: BudgetKey): string {
  return `${key.quota}:${key.providerAccountId}`;
}

/**
 * ⚠ **The bucket for the one session whose job is to discover the account**.
 *
 * `providerAccount` runs at the OAuth callback *before* any account id exists, and
 * `provider_account_id` is nullable until it answers — so that session, and `browse` beside it, have
 * no account to key on. They get a connection-scoped bucket, `` `${quota}:connection:<id>` ``, spent
 * once and never reused. That is deliberately **unpaced against the real account**, which is the
 * honest statement of what a discovery call is: one `users.getProfile` at 1 unit, one `about.get`
 * for Drive. Pretending it lands in the account's bucket would be pretending we know an identity we
 * are in the middle of asking for.
 *
 * The same fallback covers the bug-shaped case of an `active` Connection with a null account, so a
 * read is never refused over a display fact that failed to be written.
 */
export function connectionScopedBudgetAccount(connectionId: string): string {
  return `connection:${connectionId}`;
}

/**
 * **How a spend may behave when the bucket cannot pay now.** `wait: false` refuses at once with
 * {@link BudgetEmpty} instead of sleeping — for the one caller that must not wait: a receiving path's
 * owner-gate pair, answered while the provider waits for its webhook's reply. Every other
 * caller waits, which is the point of the budget (below).
 */
export interface SpendOptions {
  readonly wait?: boolean;
}

export interface RequestBudget {
  /**
   * Waits until `cost` units are available, then spends them. Rejects if `signal` aborts first.
   *
   * Waiting rather than throwing is the point: a budget that refused would push the decision back
   * into every Extractor, which is where the vendor's Gmail 429 storm came from.
   *
   * ⚠ **The wait it may perform is unbounded; the wait it may perform *on its own machinery* is
   * not.** An implementation that asks another process for the tokens has a round trip that can
   * hang, and `signal` has to reach that round trip and not only the sleep between two of them —
   * otherwise cancelling a read cancels nothing and the abort arrives at a promise nobody is
   * racing. `RedisRequestBudget` bounds it twice, by the signal and by
   * `BUDGET_COMMAND_TIMEOUT_MS`, and throws `BudgetBackendUnreachable` when the second one wins.
   */
  spend(key: BudgetKey, declaration: RequestBudgetDeclaration, signal: AbortSignal, options?: SpendOptions): Promise<void>;

  /**
   * **Pauses the whole bucket** until `untilMs` — the reaction to `throttled`. Not
   * just this call, and not just this Source: the provider told us the *account* is over this API's
   * limit, and continuing to spend from a sibling Source on the same quota is how one Source's
   * throttle becomes four. A sibling on a *different* quota is untouched, which is the whole reason
   * the bucket is per-API.
   *
   * ⚠ **It may be asynchronous, and the caller awaits it.** The in-heap bucket answers `void` and
   * the shared one answers a promise: a pause that has not reached Redis is a pause the sibling
   * process is not observing, and the runtime's next act after pausing is to sleep and try again —
   * so a fire-and-forget write would be a pause that races the retry it exists to hold back.
   *
   * ⚠ **It takes no signal, so its only bound is a deadline.** `#pauseThrottled` awaits it from
   * inside the runtime's `throttled` arm, where there is no place to put a cancellation that
   * `spend`'s does not already cover — but an awaited write to an unreachable Redis wedges a read
   * exactly as an awaited spend does, so the shared implementation bounds it by
   * `BUDGET_COMMAND_TIMEOUT_MS` and rejects with `BudgetBackendUnreachable`.
   *
   * ## ⚠⚠ The hold is a **minimum wait**, and it credits **nothing**
   *
   * A provider's `Retry-After` is honoured as *do not call this bucket again before then*, and after
   * it the bucket **resumes at its declared rate** — it does not back off further, and **the wait is
   * never treated as having refilled anything**. Both implementations park the bucket's refill clock
   * at the far end of the hold, so a pause credits no tokens and the bucket comes out of it at the
   * level it went in at.
   *
   * The measurement that forces this is Slack's, and it is sharp: `Retry-After` there is a per-method
   * **constant** — 10 seconds for two methods and 30 for a third — while the method answers again
   * within 200–800 ms. Refilling *through* a 30-second hold would hand the walk a full burst the
   * instant it lifted, straight into a meter the provider had just refused, which is the shape of a
   * self-inflicted `429` storm. **The bucket's level is the bucket's own business, and a `429` is the
   * only evidence we ever get that it was low.**
   */
  pause(key: BudgetKey, untilMs: number): void | Promise<void>;
}

/** The DI token, so the Redis implementation is a binding change rather than an import change. */
export const REQUEST_BUDGET = Symbol.for("moat8:RequestBudget");

interface Bucket {
  tokens: number;
  lastRefillMs: number;
  pausedUntilMs: number;
}

/**
 * ⚠ **In-process only, and therefore development's and the tests'.** See the header: one api and one
 * worker already hold two of these over one account, so this class is bound only when no `REDIS_URL`
 * is configured — which `platform/config` permits in development alone.
 *
 * ⚠ **It re-seeds a full burst on every restart**, and that is the second reason it is not
 * production's. `#refill` creates a missing bucket at `declaration.capacity`,
 * so every deploy, crash-loop and OOM hands the next read a whole burst instantly — the prototype's
 * opening shape, on a schedule. `RedisRequestBudget` does not, because the state outlives the
 * process; it is written down here so nobody reproduces this line in the shared bucket.
 *
 * `now` is injected so a test can drive refill without sleeping, which is the only way an assertion
 * about a rate is worth making.
 */
export class InMemoryRequestBudget implements RequestBudget {
  readonly #buckets = new Map<string, Bucket>();
  readonly #now: () => number;
  readonly #sleep: (ms: number, signal: AbortSignal) => Promise<void>;

  constructor(
    options: {
      readonly now?: () => number;
      readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
    } = {},
  ) {
    this.#now = options.now ?? Date.now;
    this.#sleep = options.sleep ?? budgetSleep;
  }

  async spend(
    key: BudgetKey,
    declaration: RequestBudgetDeclaration,
    signal: AbortSignal,
    options: SpendOptions = {},
  ): Promise<void> {
    const id = budgetKeyOf(key);
    for (;;) {
      if (signal.aborted) throw new BudgetWaitAborted(id);
      const bucket = this.#refill(id, declaration);
      const now = this.#now();

      if (bucket.pausedUntilMs > now) {
        if (options.wait === false) throw new BudgetEmpty(id);
        await this.#sleep(bucket.pausedUntilMs - now, signal);
        continue;
      }
      if (bucket.tokens >= declaration.costPerCall) {
        bucket.tokens -= declaration.costPerCall;
        return;
      }
      const missing = declaration.costPerCall - bucket.tokens;
      const perMs = declaration.refillPerMinute / 60_000;
      // A declaration with no refill can never satisfy a spend it cannot afford; that is a plugin
      // bug and it surfaces here rather than as a process that waits forever.
      if (perMs <= 0) throw new BudgetUnsatisfiable(id, declaration);
      if (options.wait === false) throw new BudgetEmpty(id);
      await this.#sleep(Math.ceil(missing / perMs), signal);
    }
  }

  pause(key: BudgetKey, untilMs: number): void {
    const id = budgetKeyOf(key);
    const bucket = this.#buckets.get(id);
    if (!bucket) {
      this.#buckets.set(id, { tokens: 0, lastRefillMs: untilMs, pausedUntilMs: untilMs });
      return;
    }
    // Never *shorten* a pause: two concurrent throttles must not talk each other out of one.
    bucket.pausedUntilMs = Math.max(bucket.pausedUntilMs, untilMs);
    // ⚠⚠ **The pause credits nothing** — see `#refill`. The refill clock jumps to the far end of the
    // hold, so the bucket comes out of it at the level it went in at.
    bucket.lastRefillMs = Math.max(bucket.lastRefillMs, untilMs);
  }

  #refill(id: string, declaration: RequestBudgetDeclaration): Bucket {
    const now = this.#now();
    const existing = this.#buckets.get(id);
    if (!existing) {
      const created: Bucket = { tokens: declaration.capacity, lastRefillMs: now, pausedUntilMs: 0 };
      this.#buckets.set(id, created);
      return created;
    }
    const elapsed = Math.max(0, now - existing.lastRefillMs);
    existing.tokens = Math.min(declaration.capacity, existing.tokens + (elapsed * declaration.refillPerMinute) / 60_000);
    // ⚠⚠ **Never move the refill clock *backwards***. `pause` parks `lastRefillMs` at the far end of the hold, and a plain `= now` here
    // would drag it back on the first spend attempt inside that hold — reinstating the very refill the
    // pause exists to withhold, and doing it silently.
    existing.lastRefillMs = Math.max(existing.lastRefillMs, now);
    return existing;
  }
}

export class BudgetWaitAborted extends Error {
  constructor(key: string) {
    super(`the read was cancelled while waiting for budget on ${key}`);
    this.name = "BudgetWaitAborted";
  }
}

/**
 * **The bucket cannot pay now, and this spend may not wait** (`wait: false`) — it is empty, or paused
 * by a throttle. Nothing was spent. The message names the key — a quota
 * and a provider account — and nothing else.
 */
export class BudgetEmpty extends Error {
  constructor(key: string) {
    super(`the budget ${key} has no token now, and this call does not wait for one`);
    this.name = "BudgetEmpty";
  }
}

export class BudgetUnsatisfiable extends Error {
  constructor(key: string, declaration: RequestBudgetDeclaration) {
    super(
      `budget ${key} can never afford a call costing ${declaration.costPerCall} — its refill is ` +
        `${declaration.refillPerMinute}/minute`,
    );
    this.name = "BudgetUnsatisfiable";
  }
}

/**
 * ⚠ **The bucket did not answer, and a read may not wait on it forever**.
 *
 * Only the shared bucket can throw it, and it is the price of the bucket being shared: the in-heap
 * one cannot fail to answer, and the Redis one is reached over a socket that can be down. It is
 * **not** a provider fact and not a plugin bug — the two conditions the other two budget errors
 * name — so a plugin's `errorClassifier` will not recognise it and the read fails as *ours*, which
 * is what `RefreshService` already does with an error that is not a `SourceReadFailed`: it fails
 * that Connection's job, once, and the next pulse is the retry.
 *
 * **A failed read is the cheap outcome and a wedged one is not**, which is the whole reason this
 * class exists. A `spend` that never returns holds one of the worker's read slots [`refresh.consumer.ts`]
 * with no way out: the read's abort signal is what SIGTERM pulls, `worker.close()` waits for the job
 * in hand, and the 30-second `stop_grace_period` turns the wait into a SIGKILL and a retry that
 * wedges the same way. A Vault whose pulse says *reading* forever is worse than one that failed and
 * says so.
 */
export class BudgetBackendUnreachable extends Error {
  constructor(key: string, timeoutMs: number) {
    super(
      `the shared budget did not answer within ${timeoutMs}ms for ${key} — the read fails rather ` +
        "than waiting on Redis with no bound",
    );
    this.name = "BudgetBackendUnreachable";
  }
}

/**
 * The wait a spend does while the bucket is short, cancellable by the read's own signal. Exported
 * because both implementations wait the same way and for the same reason — the number they wait *for*
 * is what differs, and a second copy of an abort-listener dance is a second place to leak one.
 */
export function budgetSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new BudgetWaitAborted("(aborted before waiting)"));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new BudgetWaitAborted("(aborted while waiting)"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
