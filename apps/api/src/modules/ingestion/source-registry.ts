import { validateSourceOperations } from "./source-operation.js";
import { Injectable } from "@nestjs/common";
import { z } from "zod";
import { apiHostsOf, bindsHttpOrigin } from "./auth-kind.js";
import { CONNECTION_HTTP_BUDGET } from "./connection-http-origin.js";
import { PROVIDER_CONCURRENCY } from "./bounded-concurrency.js";
import { HORIZON_DAYS_KEY } from "./horizon.js";
import { NODE_SETTINGS_KEY } from "./node-settings.js";
import {
  type BudgetKeyParts,
  type RequestBudgetDeclarations,
  maxInFlightOf,
  parseBudgetKey,
  projectDeclarationOf,
} from "./request-budget.js";
import { SOURCE_OUTCOME_KINDS } from "./source-outcome.js";
import type { ErrorClassifier } from "./source-outcome.js";
import { isAccountNameless, isAccountReadable } from "./source-plugin.js";
import type { MinReadInterval, PushDelivery, SourcePlugin } from "./source-plugin.js";
import { MAX_RESPONSE_BYTES, ResponseTooLarge } from "./transport.js";

/**
 * **The Source registry** — with the ingestion vendor gone, it is not a lookup table beside someone
 * else's `/sources` list but **the only definition of what a Source is**.
 *
 * A registry of values, keyed by `sourceType`. Two things it deliberately is not:
 *
 * - **Not a central switch.** Nothing here branches on which Source it holds. Adding one is a
 *   `register` call and zero edits to this file. What `register` adds is the handful of checks
 *   a *type* cannot make. a duplicate key, a `configSchema` that is not an object, a budget whose
 *   numbers cannot satisfy a call, cannot hold the calls the runtime keeps in flight, whose burst is
 *   a whole minute's allowance, whose lanes on one quota disagree about how many calls may be in
 *   flight, or whose hosts do not match the ones the Source may reach, a browse tree with
 *   nowhere to write what it browses or whose `selection` field is not a list of provider ids, a
 *   read interval either half of which is not a number a `max` can be taken of, a config schema
 *   that declares a secret, a
 *   classifier that cannot name an oversized response, a push Source with no delivery, a disconnect
 *   note on the wrong side of *can this Source be read again*, a Source that can name no account
 *   while claiming a readable one.
 *
 * ## What it holds, and which half of it a flag decides
 *
 * `SourceCatalog` is the only caller of `register` in `src/`, and it registers **Google Drive
 * unconditionally**. A `GOOGLE_DRIVE_ENABLED` flag was the alternative and was refused. false` in
 * `GET /api/dashboard/catalog`, **never hidden**. a flag that gates registration gates the catalog too, so an
 * unconfigured deploy would answer with a smaller product and the absence would be invisible in a
 * screenshot and in a bug report.
 *
 * The Fixture Source is the one behind `FIXTURE_SOURCE_ENABLED` — off by default, refused outside
 * development — because it is the opposite case: a Source with no provider at all. So a production
 * boot's registry holds Drive, and a development boot's holds Drive and the Fixture. Adding a real
 * Source is a second line in the catalog and **zero edits to this file**.
 */

export class DuplicateSourceType extends Error {
  constructor(sourceType: string) {
    super(`two plugins claim the source type ${JSON.stringify(sourceType)} — a catalog key names one Source`);
    this.name = "DuplicateSourceType";
  }
}

export class InvalidSourcePlugin extends Error {
  constructor(sourceType: string, reason: string) {
    super(`the ${sourceType} plugin is not registrable: ${reason}`);
    this.name = "InvalidSourcePlugin";
  }
}

export class NoSuchSource extends Error {
  constructor(sourceType: string) {
    super(`no Source is registered under ${JSON.stringify(sourceType)}`);
    this.name = "NoSuchSource";
  }
}

/**
 * What the map holds. `any` for `TRaw` is the honest type and not a shortcut: the registry stores
 * plugins whose raw pockets are *different* types, so there is no `TRaw` that describes the
 * collection. `unknown` would not do — a `Normalizer<unknown>` is not assignable from a
 * `Normalizer<GmailThread>`, because a Normalizer consumes its parameter. The type safety that
 * matters is at `register`, where the plugin is still generic, and at `SourceRuntime`, which pairs
 * an Extractor and a Normalizer that came from the same object.
 */
// biome-ignore lint/suspicious/noExplicitAny: see above — a heterogeneous registry has no TRaw.
type AnyPlugin = SourcePlugin<z.ZodType, any>;

@Injectable()
export class SourceRegistry {
  readonly #plugins = new Map<string, AnyPlugin>();

  /**
   * Registers one Source. **Startup validation**: everything that can be wrong about a
   * plugin and is not a type error is wrong *here*, loudly, before any request is served.
   */
  register<TSchema extends z.ZodType, TRaw>(plugin: SourcePlugin<TSchema, TRaw>): void {
    const { sourceType } = plugin;
    if (!sourceType.trim()) throw new InvalidSourcePlugin(sourceType, "its sourceType is empty");
    if (this.#plugins.has(sourceType)) throw new DuplicateSourceType(sourceType);
    if (plugin.instructions !== undefined) {
      const { directory, render } = plugin.instructions;
      if (!/^[a-z][a-z0-9_-]{0,119}$/.test(directory) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(directory) || typeof render !== "function") {
        throw new InvalidSourcePlugin(sourceType, "instructions require a safe Source directory and a render function");
      }
      const visibility = plugin.instructions.catalogVisibility;
      if (visibility !== undefined && (!Number.isInteger(visibility.pathDepth) || visibility.pathDepth < 2 ||
        visibility.pathDepth > 16 || visibility.kinds.length === 0 || visibility.kinds.some((kind) => !kind.trim()) ||
        typeof visibility.memberPath !== "function" || typeof plugin.instructions.projectCatalog !== "function")) {
        throw new InvalidSourcePlugin(sourceType, "catalog instructions require bounded visibility and a projection function");
      }
      if (this.list().some((existing) => existing.instructions?.directory === directory)) {
        throw new InvalidSourcePlugin(sourceType, "two Sources claim the same instruction directory");
      }
    }


    // **There is no `fullEveryMs` to validate any more**. This method
    // used to refuse an `incremental` Source declaring `fullEveryMs <= 0`, on the grounds that
    // reconciliation may only run on a full read; the field is deleted rather than retuned, so the
    // check has nothing left to be about. What replaced its job — a census, listing the corpus on
    // every read — is required by the type the moment a plugin declares `kind: "census"`, which is
    // the boot check's own preference stated in `source-plugin.ts`: a compiler edge beats a
    // constructor throw, because it lands on the author instead of on the deployment.
    if (plugin.operations) {
      try { validateSourceOperations(plugin.operations); } catch { throw new InvalidSourcePlugin(sourceType, "invalid operations declaration or JSON schemas"); }
    }
    this.#assertConfigSchemaIsAnObject(sourceType, plugin.configSchema);
    this.#assertSessionDeclaration(sourceType, plugin.authKind);
    this.#assertScopeResource(sourceType, plugin.authKind);
    this.#assertBudgetIsSpendable(sourceType, plugin.budget, apiHostsOf(plugin.authKind), plugin.authKind.kind, bindsHttpOrigin(plugin.authKind));
    this.#assertQuotasAgree(sourceType, plugin.budget);
    this.#assertSelectionHasSomewhereToLive(sourceType, plugin.selection !== null, plugin.configSchema);
    this.#assertNodeSettingsHaveSomewhereToLive(sourceType, plugin.selection?.nodeSettingKeys ?? [], plugin.configSchema);
    this.#assertHorizonIsBounded(sourceType, plugin.configSchema, plugin.enumeration.kind);
    this.#assertReadIntervalIsArithmetic(sourceType, plugin.minReadInterval);
    this.#assertConfigHoldsNoSecret(sourceType, plugin.configSchema);
    this.#assertPushHasADelivery(sourceType, plugin.enumeration);
    this.#assertDisconnectNoteMatchesRereading(sourceType, plugin.display, plugin.enumeration);
    this.#assertNamelessAccountIsUnreadable(sourceType, plugin.display);

    // **`providerAccount` has no check here, and that is a decision**. The type
    // requires it; the only thing left to verify is the string it answers with, which no boot can
    // learn, because producing one is a call to a provider on behalf of a Connection that does not
    // exist yet — and this class never talks to a provider. The connect flow compares that answer
    // with the Connection's stored `provider_account_id`. and a mismatch is
    // `ProviderAccountMismatch` [`connection-lifecycle.service.ts`]. not a reconnect"* is enforced.

    // Cheap, and it catches the classifier written as `() => undefined` during a refactor: a
    // classifier that answers with something outside the closed vocabulary would send the runtime
    // down no branch at all.
    this.#assertClassifierAnswers(sourceType, plugin.errorClassifier, plugin.authKind);

    // The cast is where a generic plugin joins a heterogeneous collection, and it is the only one
    // in this class. `SourcePlugin<TSchema, TRaw>` is not assignable to `SourcePlugin<ZodType, any>`
    // because an Extractor and a Normalizer *consume* their type parameters — which is the same
    // soundness rule that makes the registry's own type honest, and the reason `SourceRuntime` only
    // ever pairs an Extractor with the Normalizer that arrived in the same object.
    this.#plugins.set(sourceType, plugin as unknown as AnyPlugin);
  }

  #assertScopeResource(sourceType: string, authKind: SourcePlugin["authKind"]): void {
    if (authKind.kind !== "oauth2-refresh" || authKind.scopeResource === undefined) return;
    const resource = authKind.scopeResource;
    // The string itself is the prefix the grant check strips, so it must already be what the parser would print.
    let canonical = false;
    try {
      const url = new URL(resource);
      canonical = url.protocol === "https:" && url.href === resource && url.search === "" && url.hash === "" && resource.endsWith("/");
    } catch { /* not a URL */ }
    if (!canonical) {
      throw new InvalidSourcePlugin(sourceType, "its scopeResource is an absolute https URL ending in a slash");
    }
  }

  #assertSessionDeclaration(sourceType: string, authKind: SourcePlugin["authKind"]): void {
    if (authKind.kind !== "session") return;
    const endpoint = authKind.loginEndpoint;
    if (authKind.personSuppliedOrigin) {
      // `//host/…` and `/\host/…` are not paths: `new URL` would read them as another host.
      if (!/^\/(?![/\\])/.test(endpoint)) {
        throw new InvalidSourcePlugin(sourceType, "a session on a person-supplied origin declares loginEndpoint as an absolute path");
      }
      if (authKind.originHostSuffix !== undefined && !/^\.[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(authKind.originHostSuffix)) {
        throw new InvalidSourcePlugin(sourceType, "its session originHostSuffix starts with a dot and names lowercase DNS labels");
      }
      return;
    }
    if (authKind.originHostSuffix !== undefined) {
      throw new InvalidSourcePlugin(sourceType, "a session originHostSuffix is only valid with personSuppliedOrigin");
    }
    try {
      const url = new URL(endpoint);
      if (url.protocol !== "https:") throw new Error();
    } catch {
      throw new InvalidSourcePlugin(sourceType, "a session without personSuppliedOrigin declares an absolute HTTPS loginEndpoint");
    }
  }

  has(sourceType: string): boolean {
    return this.#plugins.has(sourceType);
  }

  /** The plugin, or `undefined` for a `sourceType` this build lacks — for callers that route around one. */
  find(sourceType: string): AnyPlugin | undefined {
    return this.#plugins.get(sourceType);
  }

  /** Fail closed: an unknown `sourceType` is a Connection pointing at a Source this build lacks. */
  require(sourceType: string): AnyPlugin {
    const plugin = this.#plugins.get(sourceType);
    if (!plugin) throw new NoSuchSource(sourceType);
    return plugin;
  }

  list(): readonly AnyPlugin[] {
    return [...this.#plugins.values()];
  }

  /**
   * The check this class's own header has always claimed and never made. It is here now because
   * `selection` needs to read the schema's shape, and a schema that is not an object has no shape —
   * nor a generated connect form, nor a `PUT …/config` body a plugin could refuse.
   */
  #assertConfigSchemaIsAnObject(sourceType: string, configSchema: z.ZodType): void {
    if (!(configSchema instanceof z.ZodObject)) {
      throw new InvalidSourcePlugin(
        sourceType,
        "its configSchema is not a z.object — a Connection's config is a bag of named fields, and the connect " +
          "form is generated from that bag",
      );
    }
  }

  /**
   * **The budget is a map from lane to a declaration, and its host halves must agree with
   * `apiHosts` in both directions**.
   *
   * A lane is a host, or a host and a path prefix — the second shape arrived with a provider that
   * meters per method on one hostname. A host the plugin may reach and did not budget for is a call
   * whose quota the runtime cannot name; a host it budgeted for and may not reach is a typo that
   * would never be spent against; a host budgeted **only** by prefix leaves every method it did not
   * name unmetered. All three are silent until the read that needs them.
   *
   * **`capacity` is bounded from both ends and the two bounds are about different things.** From
   * below by `maxInFlight * costPerCall` (`PROVIDER_CONCURRENCY` unless the lane declares fewer),
   * because the bucket must not be a tighter limit on simultaneity than the semaphore that is
   * supposed to be the limit; from above by a quarter of a minute's refill, because a bucket seeded
   * full on every process start is an unpaced opening burst. Between them, a plugin has room to be
   * conservative and none to be reckless — and a `refillPerMinute` that leaves no room at all is a
   * provider whose ceiling cannot carry this Source's dearest call `maxInFlight` times, which is
   * worth failing a boot over.
   *
   * `directConn` is the one shape with no host to key on — it reaches a database rather than a URL —
   * so it declares exactly one budget and `BudgetedSqlTransport` spends from that. It
   * may not declare `maxInFlight`: that transport has no semaphore to size.
   */
  #assertBudgetIsSpendable(
    sourceType: string,
    budget: RequestBudgetDeclarations,
    apiHosts: readonly string[],
    authKind: string,
    originSupplied: boolean,
  ): void {
    // A lane's project bucket is held to the same teeth as the lane: it is spent on every call too.
    const lanes = Object.entries(budget).flatMap(([host, declaration]) => {
      const project = projectDeclarationOf(declaration);
      return project === undefined ? [[host, declaration] as const] : [[host, declaration] as const, [`${host} (project)`, project] as const];
    });
    for (const [host, declaration] of lanes) {
      if (declaration.subject !== undefined && declaration.subject !== "providerAccount" && declaration.subject !== "credentialOwner") {
        throw new InvalidSourcePlugin(sourceType, `its budget for ${host} declares an unknown subject`);
      }
      if (authKind === "directConn" && declaration.subject === "credentialOwner") {
        throw new InvalidSourcePlugin(sourceType, "a directConn budget uses the providerAccount subject");
      }
      if (!declaration.quota.trim()) {
        throw new InvalidSourcePlugin(
          sourceType,
          `its budget for ${host} names no quota — the key is (quota, account), and for Google the quota is the ` +
            "API rather than the vendor, because Google meters per API",
        );
      }
      if (declaration.capacity <= 0 || declaration.costPerCall <= 0) {
        throw new InvalidSourcePlugin(sourceType, `its budget for ${host} declares a capacity or a per-call cost of zero`);
      }
      if (declaration.costPerCall > declaration.capacity) {
        throw new InvalidSourcePlugin(
          sourceType,
          `one call to ${host} costs ${declaration.costPerCall} against a bucket that holds ${declaration.capacity} — ` +
            "the first request would wait forever. capacity is the burst the provider will take at once, so it must " +
            "hold at least one call",
        );
      }
      // **A lane may declare fewer calls in flight, and only fewer**.
      // The range is the whole of what makes the field safe for a plugin to hold: above
      // `PROVIDER_CONCURRENCY` it would be a plugin raising the runtime's own policy — the thing
      // `bounded-concurrency.ts` refuses a plugin — and below one, or fractional, it is a semaphore
      // no call can pass.
      const inFlight = maxInFlightOf(declaration);
      if (!Number.isInteger(inFlight) || inFlight < 1 || inFlight > PROVIDER_CONCURRENCY) {
        throw new InvalidSourcePlugin(
          sourceType,
          `its budget for ${host} declares a maxInFlight of ${declaration.maxInFlight} — it must be an integer from 1 ` +
            `to ${PROVIDER_CONCURRENCY}. It can only lower how many of this lane's calls are in flight at once; ` +
            "PROVIDER_CONCURRENCY is the runtime's policy and no declaration raises it. Omit it for the default",
        );
      }
      // ⚠⚠ **The bucket must not become a second, tighter limit on simultaneity than the semaphore**
      // [added 2026-08-07; `bounded-concurrency.ts`, `source-runtime.ts`'s body pass].
      //
      // The tooth below caps `capacity` from above and `costPerCall > capacity` floors it at *one*
      // call, and between them was the hole the design actually rests on: the runtime fetches bodies
      // at `PROVIDER_CONCURRENCY` in flight, and `BudgetedHttpTransport` spends `costPerCall` per
      // call from one bucket — so a declaration holding fewer than that many calls' worth makes the
      // fourth, third and even second request block on a refill that is metered *per minute*.
      // `{capacity: 40, refillPerMinute: 6000, costPerCall: 40}` passed all four other checks and
      // gave an **effective concurrency of one**: a read four times slower than the number in
      // `bounded-concurrency.ts` says it is, with nothing anywhere reporting the disagreement, and a
      // Gmail backfill measured in days rather than hours.
      //
      // The floor is the semaphore's own number and not a taste: below it the two bounds contradict
      // each other, and this class is where two declarations made in different files are held
      // against one another.
      //
      // ⚠ **The semaphore's number is the lane's `maxInFlight`**. The
      // tooth used `PROVIDER_CONCURRENCY` for every lane, and for a lane *meant* to go one at a time —
      // Fathom's heavy endpoints, ten a minute per token — it demanded four calls' worth of burst and
      // refused the right answer. The bucket refills continuously, so `capacity` bounds bursts and not
      // speed; what the tooth catches is a *fast* lane that quietly serialises, and a lane that
      // declared one call in flight is serialising on purpose, in the open.
      if (declaration.capacity < inFlight * declaration.costPerCall) {
        const simultaneity =
          declaration.maxInFlight === undefined
            ? `this runtime runs ${PROVIDER_CONCURRENCY} provider calls at once (PROVIDER_CONCURRENCY)`
            : `this lane declares ${inFlight} provider calls at once (maxInFlight)`;
        throw new InvalidSourcePlugin(
          sourceType,
          `its budget for ${host} holds ${declaration.capacity} units against a per-call cost of ` +
            `${declaration.costPerCall}, which is ${Math.floor(declaration.capacity / declaration.costPerCall)} calls — ` +
            `but ${simultaneity}, so the bucket would become a tighter limit on simultaneity than the semaphore and ` +
            "the body pass would run at an effective concurrency of one. Raise capacity to at least " +
            `${inFlight * declaration.costPerCall} — and if the ceiling below then refuses it, refillPerMinute is too ` +
            "small for this Source's dearest call, which is a fact about the provider rather than a number to fudge. " +
            "A lane meant to have fewer calls in flight says so with maxInFlight",
        );
      }
      // **`capacity` is the burst, and a burst nobody bounded is the prototype's incident**. `refillPerMinute` bounds the *average*; `capacity` is what may be spent
      // before the first refill matters, and `#refill` seeds a missing bucket at exactly `capacity`
      // (`request-budget.ts`), so a declaration with `capacity == refillPerMinute` hands a full
      // minute's allowance to every process start, every deploy and every crash-loop. That is the
      // observed shape: thousands of requests through, then 226 refusals in one window, arriving as
      // a 403 with no `errors[]` that reads like an ordinary provider refusal
      //. The rule the shipped declarations are written
      // to is *capacity ≈ four seconds of refill, floored at ten calls*; the tooth is looser than
      // the rule on purpose — it refuses a quarter of a minute, which is the point past which no
      // honest reading of "a burst" survives — so a plugin has room to be conservative and none to
      // be reckless.
      //
      // ⚠ **The message names the *enforced* floor separately from the house rule, because they are
      // different numbers and it used to name only the second.** *"Never below ten calls' worth"* is
      // a house convention and nothing checks it (Fathom's heavy lane breaks it on purpose); what is
      // checked is the concurrency floor above. A refusal that recommends a bound the code does not
      // hold is a refusal that will be believed, and this one is read by whoever is holding the
      // pager.
      if (declaration.capacity * 4 > declaration.refillPerMinute) {
        const fourSeconds = Math.ceil(declaration.refillPerMinute / 15);
        const keptInFlight =
          declaration.maxInFlight === undefined
            ? `${PROVIDER_CONCURRENCY} calls this runtime keeps in flight`
            : `${inFlight} calls this lane keeps in flight (maxInFlight)`;
        const inFlightUnits = inFlight * declaration.costPerCall;
        const tenCalls = 10 * declaration.costPerCall;
        throw new InvalidSourcePlugin(
          sourceType,
          `its budget for ${host} holds ${declaration.capacity} units against a refill of ` +
            `${declaration.refillPerMinute} a minute — the bucket is seeded full on every process start, so that is ` +
            `an opening burst of ${Math.floor(declaration.capacity / declaration.costPerCall)} calls that the ` +
            "provider meters per minute and we do not pace at all. Lower capacity to about four seconds of refill " +
            `(${fourSeconds}); the enforced floor is the ${keptInFlight} ` +
            `(${inFlightUnits}) and the house rule is ten calls' worth (${tenCalls}). ` +
            "Leave refillPerMinute at the documented ceiling — the ceiling is what the provider grants, capacity is " +
            "only how much of it may be spent at once",
        );
      }
    }

    // The person supplies the host, so there is none to declare:
    // the Runtime keys the one `$connection` budget by the sealed origin's host.
    if (originSupplied) {
      if (apiHosts.length !== 0 || Object.keys(budget).length !== 1 || !(CONNECTION_HTTP_BUDGET in budget)) {
        throw new InvalidSourcePlugin(
          sourceType,
          `a person-supplied origin has no static apiHosts and exactly one ${CONNECTION_HTTP_BUDGET} budget`,
        );
      }
      return;
    }

    // **The direct-connection arm stays bare, and returns before every key rule below**. A `directConn` Source reaches a database rather than a URL: its single key names
    // no host, so there is no host half to parse, nothing to hold against `apiHosts`, and no path a
    // lane could narrow. `BudgetedSqlTransport` is handed that one declaration and never looks a
    // lane up at all.
    if (authKind === "directConn") {
      if (Object.keys(budget).length !== 1) {
        throw new InvalidSourcePlugin(
          sourceType,
          "a directConn Source reaches a database rather than a URL, so it declares exactly one budget; this one " +
            `declares ${Object.keys(budget).length}`,
        );
      }
      // `maxInFlight` sizes the HTTP transport's semaphore, and `BudgetedSqlTransport` has none: a
      // declaration of it here is a bound nothing enforces, which is worse than no declaration.
      if (Object.values(budget).some((declaration) => declaration.maxInFlight !== undefined)) {
        throw new InvalidSourcePlugin(
          sourceType,
          "its budget declares maxInFlight, which sizes the HTTP transport's in-flight semaphore — a directConn " +
            "Source reaches a database through a transport with no semaphore, so the bound would be enforced by " +
            "nothing. Omit it",
        );
      }
      return;
    }

    // **A key is a host or a host with a path prefix, and everything below reads its two halves**. A key that is neither is a declaration nothing will ever match. the lookup
    // skips what it cannot parse.
    const parsed = new Map<string, BudgetKeyParts>();
    for (const key of Object.keys(budget)) {
      const parts = parseBudgetKey(key);
      if (!parts) {
        throw new InvalidSourcePlugin(
          sourceType,
          `its budget key ${JSON.stringify(key)} is neither a host nor a host with a path prefix — a key is ` +
            "`api.example.com` or `api.example.com/v1/method`, its path made of whole segments and carrying no " +
            "query and no fragment, because a lane is matched on the pathname alone",
        );
      }
      parsed.set(key, parts);
    }

    // **Two keys that differ only in the case of their host half are one lane written twice**, and
    // which of them a spend lands in would be whichever `Object.entries` yielded last. The host half
    // is case-insensitive and the path half is not, so this compares exactly the normalised form the
    // lookup compares.
    const canonical = new Map<string, string>();
    for (const [key, parts] of parsed) {
      const lane = `${parts.host}${parts.path}`;
      const first = canonical.get(lane);
      if (first !== undefined) {
        throw new InvalidSourcePlugin(
          sourceType,
          `its budget declares ${JSON.stringify(first)} and ${JSON.stringify(key)}, which are one lane — the host ` +
            "half of a key is case-insensitive, so only one of the two could ever be spent from",
        );
      }
      canonical.set(lane, key);
    }

    // Both directions below are about the **host half** of a key: a path prefix narrows a lane
    // within a host it is already allowed to reach, and `apiHosts` has nothing to say about paths.
    const budgeted = [...new Set([...parsed.values()].map((parts) => parts.host))];
    const bare = new Set([...parsed.values()].filter((parts) => parts.path === "").map((parts) => parts.host));
    const reachable = apiHosts.map((host) => host.toLowerCase());

    const unbudgeted = reachable.filter((host) => !budgeted.includes(host));
    if (unbudgeted.length > 0) {
      throw new InvalidSourcePlugin(
        sourceType,
        `it may reach ${unbudgeted.join(", ")} and declares no budget for it — every host a Source can call spends ` +
          "from a named quota, and the boot is where a missing one is cheap to notice",
      );
    }

    // ⚠ **Every host needs a bare-host key, because the bare host is the catch-all and the catch-all
    // is where every typo lands**. A host budgeted only by lanes leaves
    // its unlisted methods with no declaration at all — `auth.test` under a Slack map that names only
    // the two methods the census walks — and an unmatched call is `BudgetNotDeclared` at read time,
    // which is the failure this whole method exists to move to the boot. It is also the other half of
    // a rule nothing at registration can enforce: a **mis-spelled** prefix cannot fail a boot, since
    // no boot can know which paths a Source will call, so it silently never matches and its calls are
    // priced at the bare host instead — which is only safe while the bare host is the pessimistic
    // lane, and that pessimism is a plugin author's to keep.
    const laneOnly = reachable.filter((host) => !bare.has(host) && budgeted.includes(host));
    if (laneOnly.length > 0) {
      throw new InvalidSourcePlugin(
        sourceType,
        `it budgets ${laneOnly.join(", ")} only by path prefix and never bare — the bare host is the catch-all every ` +
          "call that matches no prefix is priced at, including the ones a mis-spelled prefix was meant to catch, so " +
          "a host without one leaves its unlisted methods unmetered. Add a bare-host key, and make it the " +
          "pessimistic lane",
      );
    }

    const unreachable = budgeted.filter((host) => !reachable.includes(host));
    if (unreachable.length > 0) {
      throw new InvalidSourcePlugin(
        sourceType,
        `it budgets ${unreachable.join(", ")}, which its AuthKind does not list among the hosts it may reach — the ` +
          "transport would refuse that destination, so the declaration is a typo rather than a policy",
      );
    }
  }

  /**
   * ⚠ **Every lane on one quota must declare the same `maxInFlight`, because they share one
   * semaphore**.
   *
   * The transport's semaphore is keyed `(quota, account)` — the bucket's key — so two lanes on one
   * quota are one counter, and a counter has one size. Left to disagree, the size would be whichever
   * lane's call arrived: a lane of one would wait behind calls a lane of four let through, and neither
   * number would be the bound. An omitted value is the default, so a lane of one beside an undeclared
   * lane on the same quota is a disagreement.
   *
   * **Across plugins as well as within one**, because a quota is shared by design — two Sources can
   * draw on one (`request-budget.ts`) — and the semaphore is process-wide. The plugins already held
   * agreed with each other when they were registered, so the first lane seen on a quota speaks for it.
   */
  #assertQuotasAgree(sourceType: string, budget: RequestBudgetDeclarations): void {
    const sized = new Map<string, { readonly lane: string; readonly maxInFlight: number; readonly subject: string }>();
    for (const held of this.#plugins.values()) {
      for (const [key, declaration] of Object.entries(held.budget)) {
        if (sized.has(declaration.quota)) continue;
        sized.set(declaration.quota, {
          lane: `the ${held.sourceType} Source's ${JSON.stringify(key)}`,
          maxInFlight: maxInFlightOf(declaration),
          subject: declaration.subject ?? "providerAccount",
        });
      }
    }

    for (const [key, declaration] of Object.entries(budget)) {
      const maxInFlight = maxInFlightOf(declaration);
      const subject = declaration.subject ?? "providerAccount";
      const first = sized.get(declaration.quota);
      if (first === undefined) {
        sized.set(declaration.quota, { lane: JSON.stringify(key), maxInFlight, subject });
        continue;
      }
      if (first.subject !== subject) {
        throw new InvalidSourcePlugin(sourceType, `two lanes on quota ${JSON.stringify(declaration.quota)} disagree about their subject: ${first.subject} and ${subject}`);
      }
      if (first.maxInFlight !== maxInFlight) {
        throw new InvalidSourcePlugin(
          sourceType,
          `two lanes on quota ${JSON.stringify(declaration.quota)} disagree about how many calls may be in flight: ` +
            `${first.lane} declares maxInFlight ${first.maxInFlight} and ${JSON.stringify(key)} declares maxInFlight ` +
            `${maxInFlight} (an omitted maxInFlight is ${PROVIDER_CONCURRENCY}). A quota's lanes share one semaphore, ` +
            "keyed (quota, account), and a semaphore has one size — declare maxInFlight " +
            `${first.maxInFlight} on every lane of the quota`,
        );
      }
    }
  }

  /**
   * **A browse tree needs somewhere to write what was browsed**: a selection lives in
   * `connections.config.selection` — no column, no table — so a Source that offers one and whose
   * `configSchema` has no `selection` field would let a user pick a subtree that the config write
   * then refuses. The two halves are declared in different slots and this is the only place they
   * can be held against each other.
   *
   * **The field's *type* is checked here too, and the failure it catches is silent**. A plugin declaring `selection: z.string()` boots cleanly today:
   * `selectionIdsOf` reads a non-array as `[]` (`connect.service.ts`), so `selectionWidened` answers
   * `false` for **every** config write, the cursor survives a widening it should have discarded, and
   * the newly visible part of the corpus is never enumerated — a Connection that quietly syncs less
   * than the user asked for, with nothing anywhere saying so. The type half is decidable from the
   * `ZodObject` shape this check already reads, so it costs nothing to make it a tooth.
   *
   * ⚠ **What this check buys, precisely**: only that the field's type
   * cannot be silently wrong. A plugin may still *read* its own `selection` however it likes, and
   * *"empty means the whole corpus"* is a convention imposed on every Source that no schema can
   * decide. That accepted cost is written into the refusal message below rather than only here,
   * because the message is what a plugin author reads at the moment they declare the field.
   */
  #assertSelectionHasSomewhereToLive(sourceType: string, hasSelection: boolean, configSchema: z.ZodType): void {
    if (!hasSelection) return;
    const shape = configSchema instanceof z.ZodObject ? (configSchema.shape as Record<string, unknown>) : {};
    if (!("selection" in shape)) {
      throw new InvalidSourcePlugin(
        sourceType,
        "it offers a browse tree and its configSchema has no `selection` field — a selection lives in " +
          "connections.config.selection, so there would be nowhere to write what the user picked",
      );
    }

    // `.default([])` is how a `PUT` of `{}` stays a well-formed *everything* (`driveConfigSchema`),
    // and `.optional()` is the same intent spelled differently, so both are unwrapped rather than
    // refused. Nothing else is: a wrapper that transforms or refines the value is a plugin deciding
    // what a selection *means*, which is the half this check does not own.
    let field: unknown = shape.selection;
    while (field instanceof z.ZodDefault || field instanceof z.ZodOptional) field = field.unwrap();

    if (!(field instanceof z.ZodArray) || !(field.element instanceof z.ZodString)) {
      throw new InvalidSourcePlugin(
        sourceType,
        "its `selection` config field is not an array of strings — the connect path reads it as a list of provider " +
          "ids where **empty means the whole corpus** (`connect.service.ts`), and anything else " +
          'reads as "no selection", so no widening is ever detected and the newly visible part of the corpus is ' +
          "never enumerated. Declare it `z.array(z.string())`, optionally with `.default([])`",
      );
    }
  }

  /**
   * **Node settings need somewhere to live, and nothing else may live there**. A per-node setting is served by `browse` and kept in
   * `connections.config.nodeSettings`; the registry never calls `browse`, so the static
   * `nodeSettingKeys` is what it holds the config against. Both directions are refused:
   *
   * - **Keys with no field** — the SPA shows a select whose choice the plugin's schema then strips
   *   from every save, silently.
   * - **A field with no keys** — a stored list the browse overlay never reads, because it passes
   *   declared keys only.
   *
   * The field must be a list of `{ node, key, value }` strings, never a map keyed by node id: the
   * wire edge renames object keys recursively, so `public.order_items` would come back as
   * `public.orderItems` (§17 C13). `.default()` and `.optional()` are unwrapped, as for `selection`.
   */
  #assertNodeSettingsHaveSomewhereToLive(
    sourceType: string,
    nodeSettingKeys: readonly string[],
    configSchema: z.ZodType,
  ): void {
    const shape = configSchema instanceof z.ZodObject ? (configSchema.shape as Record<string, unknown>) : {};
    const declared = NODE_SETTINGS_KEY in shape;

    if (nodeSettingKeys.length === 0) {
      if (declared) {
        throw new InvalidSourcePlugin(
          sourceType,
          "its configSchema has a `nodeSettings` config field and its selection declares no node setting keys — " +
            "the browse overlay passes declared keys only, so nothing stored there would ever be shown or read",
        );
      }
      return;
    }

    if (!declared) {
      throw new InvalidSourcePlugin(
        sourceType,
        `it declares node settings (${nodeSettingKeys.join(", ")}) and its configSchema has no \`nodeSettings\` field — ` +
          "a choice made beside a node lives in connections.config.nodeSettings, so the schema would strip every save" +
          ("node_settings" in shape
            ? ". It is spelled `node_settings`: configSchema sees keys after the wire edge camel-cases them"
            : ""),
      );
    }

    let field: unknown = shape[NODE_SETTINGS_KEY];
    while (field instanceof z.ZodDefault || field instanceof z.ZodOptional) field = field.unwrap();
    const element: unknown = field instanceof z.ZodArray ? field.element : undefined;
    const entry = element instanceof z.ZodObject ? (element.shape as Record<string, unknown>) : undefined;
    if (entry === undefined || !["node", "key", "value"].every((name) => entry[name] instanceof z.ZodString)) {
      throw new InvalidSourcePlugin(
        sourceType,
        "its `nodeSettings` config field is not a list of `{ node, key, value }` strings — a map keyed by node id " +
          "does not survive the wire edge, which renames object keys recursively (`public.order_items` would be " +
          "stored as `public.orderItems`). Declare it `z.array(z.object({ node: z.string(), key: z.string(), " +
          "value: z.string() }))`, optionally with `.default([])`",
      );
    }
  }

  /**
   * ⚠⚠ **A horizon must be bounded, and it must sit beside an enumeration that can retire what falls
   * out of it**.
   *
   * `horizonDays` is a **reserved config key**, not a port slot. so it is a convention, and this
   * is what makes the convention enforceable rather than hopeful. It lives beside
   * `#assertSelectionHasSomewhereToLive` because it is the same kind of check: two slots declared
   * apart whose agreement nothing else can hold. The key itself comes from `ingestion/horizon.ts`,
   * the one spelling every generic reader imports.
   *
   * Three refusals, each for a failure that is otherwise silent until somebody's files are gone:
   *
   * - **Not an integer, or a minimum below 1.** A horizon of `0` is a Connection whose census names
   *   nothing, and *"a complete census over an empty corpus"* is the one shape this whole design is
   *   built to make unreachable — it is a deletion permit over the whole Connection. A fractional
   *   day is not a floor: the floor is the start of a whole UTC day.
   * - **No maximum.** The horizon is the cost lever: unbounded, one config write asks a provider for
   *   every message it has ever held, and the read that results is not one anybody has priced. A
   *   ceiling is what makes the worst case a number.
   *
   * And never a particular one.** Slack's ceiling of thirty days is that
   *   Source's stopgap. the maximum lives
   *   in the plugin's schema and nowhere else. so this tooth does not know it.
   *
   *   ⚠ **`Number.MAX_SAFE_INTEGER` is read as *no maximum*, and it has to be**: Zod's `.int()`
   *   supplies the safe-integer range on its own, so `z.number().int().min(1)` arrives here already
   *   carrying `maximum: 9007199254740991` and a check for a merely *finite* number would pass every
   *   schema that never declared a ceiling at all. The bound a plugin author chose is the one below
   *   the language's own.
   * - ⚠⚠ **An `incremental` or `pushOnly` enumeration.** This is the sharp one, and it is not about
   *   cost at all. Retirement here *falls out of ordinary reconciliation*: the enumeration stops
   *   naming what fell out of the horizon and reconciliation removes what was not named. An
   *   `incremental` Source names **changes**, so days that quietly aged out are never named and
   *   never retire — the horizon becomes a floor on *fetching* and no floor at all on *keeping*, and
   *   it is the widening trap with no escape besides. `pushOnly` retires nothing by construction.
   *   Only `census` and `alwaysFull` re-state the whole corpus on every pass, which is exactly what
   *   a sliding horizon needs somebody to do.
   *
   * **The generated JSON Schema rather than the Zod object**, for `#assertConfigHoldsNoSecret`'s
   * reason: it is the document the catalog serves and the connect form is generated from, so a
   * bound that is there in Zod and absent from the document is a bound the form does not enforce.
   */
  #assertHorizonIsBounded(sourceType: string, configSchema: z.ZodType, enumeration: string): void {
    const document = z.toJSONSchema(configSchema, { io: "input" }) as {
      readonly properties?: Record<string, Record<string, unknown> | undefined>;
    };
    const horizon = document.properties?.[HORIZON_DAYS_KEY];
    if (horizon === undefined) return;

    const minimum = horizon["minimum"];
    const maximum = horizon["maximum"];
    if (
      horizon["type"] !== "integer" ||
      typeof minimum !== "number" ||
      minimum < 1 ||
      typeof maximum !== "number" ||
      !Number.isFinite(maximum) ||
      maximum >= Number.MAX_SAFE_INTEGER
    ) {
      throw new InvalidSourcePlugin(
        sourceType,
        `its \`${HORIZON_DAYS_KEY}\` config field is not an integer with a minimum of at least 1 and a finite ` +
          "maximum — a horizon of zero days is a complete enumeration over an empty corpus, which is a deletion " +
          "permit over the whole Connection, and an unbounded one is a read nobody has priced. Declare it " +
          "`z.number().int().min(1).max(N)`",
      );
    }

    if (enumeration !== "census" && enumeration !== "alwaysFull") {
      throw new InvalidSourcePlugin(
        sourceType,
        `it declares a \`${HORIZON_DAYS_KEY}\` horizon beside a ${enumeration} enumeration — retirement falls out ` +
          "of ordinary reconciliation, so only an enumeration that re-states the whole corpus on every pass " +
          "(`census` or `alwaysFull`) can stop naming what fell out of the horizon. An `incremental` Source names " +
          "changes, so a day that aged out is never named and never retires; a `pushOnly` one retires nothing at all",
      );
    }
  }

  /**
   * ⚠⚠ **`connections.config` may not hold a credential, and this is what makes that a property
   * rather than a convention**.
   *
   * `config` is plaintext `jsonb` and `GET /api/dashboard/connections/:id/config` serves it back
   * **verbatim**. Nothing stopped a plugin routing a secret there: JSON Schema's two *do not show
   * this back* keywords — `writeOnly: true` and `format: "password"` — were rendered by the
   * dashboard's config-form generator as a password box whose value went into the flat `config`
   * record like any other field. That generator's own comment said the shape was *"written and
   * unreachable… no plugin declares a `writeOnly` string today"*, and *reachable* was one plugin
   * away.
   *
   * So the boot refuses it, here, beside `#assertSelectionHasSomewhereToLive` and for its reason: a
   * misconfiguration stops the boot rather than the first read. A Source that needs a
   * credential from a person gets the route built for one, which seals it into `credentials` under
   * the cipher — never a column a config read hands straight back.
   *
   * **The generated JSON Schema rather than the Zod object**, because that is the document the
   * catalog serves and the form is generated from: checking the artefact both readers actually see
   * is the only check that cannot be sidestepped by a wrapper Zod spells differently. It walks the
   * whole document rather than the top level — a secret nested inside an object property or an array
   * item is the same secret in the same column.
   */
  #assertConfigHoldsNoSecret(sourceType: string, configSchema: z.ZodType): void {
    const document: unknown = z.toJSONSchema(configSchema, { io: "input" });

    const findSecret = (node: unknown, path: string): string | undefined => {
      if (Array.isArray(node)) {
        for (const [index, item] of node.entries()) {
          const found = findSecret(item, `${path}[${index}]`);
          if (found !== undefined) return found;
        }
        return undefined;
      }
      if (typeof node !== "object" || node === null) return undefined;

      const fields = node as Record<string, unknown>;
      if (fields.writeOnly === true || fields.format === "password") return path;

      for (const [key, value] of Object.entries(fields)) {
        const found = findSecret(value, path === "" ? key : `${path}.${key}`);
        if (found !== undefined) return found;
      }
      return undefined;
    };

    const secret = findSecret(document, "");
    if (secret !== undefined) {
      throw new InvalidSourcePlugin(
        sourceType,
        `its configSchema declares a secret at ${JSON.stringify(secret)} — a \`writeOnly\` or ` +
          '`format: "password"` string. `connections.config` is plaintext jsonb that ' +
          "GET /api/dashboard/connections/:id/config serves back verbatim, so a credential declared there is a " +
          "credential handed to whoever can read that route. A Source whose person brings a credential takes it " +
          "through the connect route that seals it into `credentials`, never through config",
      );
    }
  }

  /**
   * ⚠ **A push Source must say how its provider is pointed at this server**.
   *
   * The type already requires `delivery` on the `pushOnly` arm; this is the half a type cannot hold —
   * a plugin assembled by a spread or a cast, or a delivery whose members are not what the connect
   * path will call. Without one, a connect writes a Connection whose provider delivers nowhere: the
   * read walks a store nothing ever fills, and nothing anywhere says so. The endpoint path is checked
   * for shape only; that it is a *registered public route* is the webhook's test, beside the route.
   */
  #assertPushHasADelivery(sourceType: string, enumeration: SourcePlugin["enumeration"]): void {
    if (enumeration.kind !== "pushOnly") return;
    const delivery: Partial<PushDelivery> | undefined = enumeration.delivery;
    if (
      delivery === undefined ||
      typeof delivery.endpointPath !== "string" ||
      !delivery.endpointPath.startsWith("/") ||
      typeof delivery.acceptsOrigin !== "function" ||
      typeof delivery.registeredEndpoint !== "function" ||
      typeof delivery.register !== "function" ||
      typeof delivery.unregister !== "function"
    ) {
      throw new InvalidSourcePlugin(
        sourceType,
        "it declares a `pushOnly` enumeration without a whole delivery — the provider must be told where to " +
          "deliver, or a connect would write a Connection its provider never reaches and whose reads find " +
          "nothing, for ever. Declare `enumeration.delivery` with an absolute `endpointPath`, the three " +
          "members the connect path calls — `acceptsOrigin`, `registeredEndpoint` and `register` — and the " +
          "`unregister` a disconnect calls after it commits",
      );
    }
  }

  /**
   * ⚠⚠ **A disconnect note, exactly for a Source that cannot be read again**.
   *
   * Both directions are refusals, because the note *replaces* two sentences of the disconnect dialog:
   * *nothing changes inside the account* and *connecting again downloads everything from the start*.
   * On a `pushOnly` Source both are false — what was pushed is gone for good, and our delivery is taken
   * back at the provider — so a plugin without a note would have the dialog promise a person a second
   * copy that does not exist. On any other Source both are true, so a note there would take a true
   * sentence off the dialog. The note is tied to the declaration that decides which is the case.
   */
  #assertDisconnectNoteMatchesRereading(
    sourceType: string,
    display: SourcePlugin["display"],
    enumeration: SourcePlugin["enumeration"],
  ): void {
    const note: unknown = display.disconnectNote;
    if (enumeration.kind === "pushOnly") {
      if (typeof note !== "string" || note.trim() === "") {
        throw new InvalidSourcePlugin(
          sourceType,
          "it declares a `pushOnly` enumeration without a disconnect note — what it received cannot be read " +
            "again, so the disconnect dialog's generic promise that connecting again downloads everything " +
            "would be false. Declare `display.disconnectNote` in the plugin's own words",
        );
      }
      return;
    }
    if (note !== undefined) {
      throw new InvalidSourcePlugin(
        sourceType,
        `it declares a disconnect note beside a \`${enumeration.kind}\` enumeration — the note replaces ` +
          "the dialog's clauses that connecting again downloads everything and that nothing changes at the " +
          "provider, and both are true for a Source that can be read again. Only a `pushOnly` Source declares one",
      );
    }
  }

  /**
   * ⚠ **A Source that can name no account may not also claim a readable one**.
   *
   * The two declarations came out of one flag and they are still about one person's screen: declaring
   * `accountNameless` makes the connect form ask for a name *because nothing else can name the
   * account*, and declaring `accountReadable` says the provider's account id is fit to be shown. A
   * plugin claiming both says the account is both unnameable and readable — and the card would then
   * show the machine key the person was just asked to write a name instead of.
   *
   * Here rather than in the type, because the honest type of the pair is two optional booleans: only
   * one of the four combinations is wrong, and the other three are all shipped.
   */
  #assertNamelessAccountIsUnreadable(sourceType: string, display: SourcePlugin["display"]): void {
    if (isAccountNameless(display) && isAccountReadable(display)) {
      throw new InvalidSourcePlugin(
        sourceType,
        "it declares that it can name no account and that its provider account is readable — the person is " +
          "asked for a name precisely because nothing else names this account, so a card that then showed " +
          "the account id would show the machine key the name stands in for. Drop one: " +
          "`display.accountReadable` for a Source whose account has no name, `display.accountNameless` for " +
          "one whose provider names it",
      );
    }
  }

  /**
   * **Both halves of the fourteenth slot must be numbers a `max` can be taken of**.
   *
   * The type says `number`, and `number` in TypeScript includes `NaN`, `Infinity` and `-1`. Each of
   * those is silent in a different direction and none of them is caught by a read that only ever
   * compares: a `NaN` floor makes every comparison `false`, so the gate vanishes for that Source and
   * nothing anywhere says so; an infinite one reads a Connection exactly once and never again; a
   * negative one is a floor that is not a floor. This is the boot check the type cannot make, which
   * is what this class is for.
   *
   * There is no upper bound and there should not be: a Source whose pass takes hours is the case the
   * slot exists for, and a ceiling here would be this file guessing at a provider's cost.
   */
  #assertReadIntervalIsArithmetic(sourceType: string, minReadInterval: MinReadInterval): void {
    for (const [half, value] of Object.entries(minReadInterval)) {
      if (!Number.isFinite(value) || value < 0) {
        throw new InvalidSourcePlugin(
          sourceType,
          `its minReadInterval.${half} is ${value} — both halves are read as numbers in a ` +
            "`max(floorMs, passMultiple * lastPassMs)`, so a NaN silently removes the gate, an infinity reads the " +
            "Connection once and never again, and a negative is a floor that is not one. Declare `{floorMs: 0, " +
            "passMultiple: 0}` for a Source that wants no gate",
        );
      }
    }
  }

  /**
   * Two probes. The first is the closed vocabulary; the second is the one obligation a classifier
   * can forget at no visible cost until a Connection is dead.
   *
   * **`ResponseTooLarge` must be `unretrievable`.** It is *our* error class (`transport.ts`), thrown
   * mid-stream when a response passes `MAX_RESPONSE_BYTES`, so the probe is constructible with no
   * provider knowledge at all — which is what makes this check generic where the ordered-403 rules
   * are not. A classifier that has no arm for it answers `fatal`, and `fatal` ends **every** read of
   * the Connection, permanently, over one object: observed on Drive before the ninth outcome
   * existed, and reachable by a stranger who shares a >32 MiB file at the account's address.
   *
   * **`unretrievable` and not merely "not `fatal`"**, because the refusal message is the whole
   * point: the object exists, its content will not fit through this Source at any point in the
   * future, and its absence from a read is not evidence anybody may delete on
   * (`sources/google-drive/errors.ts` argues it in full).
   *
   * **Gated on the plugin reaching a transport that can throw it**: at least one API host, or a
   * `directConn` database. A Source that reaches neither can never be handed a `ResponseTooLarge` by
   * a transport it never touches, so the Fixture (`apiHosts: []`) is exempt rather than made to carry
   * an arm about a ceiling it cannot reach.
   *
   * ⚠ **"No API host" is not "no transport"**. A `directConn`
   * Source declares no host — it dials a database — and its SQL transport's `query` answers
   * `ResponseTooLarge` past its byte ceiling as the HTTP one does, so it is not exempt: a gate on
   * `apiHosts` alone would exempt exactly the Source whose catalog pages come nearest the ceiling.
   *
   * One objection is legitimate and its answer is the same refusal: a Source whose *listing* can
   * approach 32 MiB genuinely cannot place this error, because it would be answering `unretrievable`
   * about an object it cannot name — which the runtime already degrades to `forbidden`
   * (`source-outcome.ts`). The fix there is a bounded listing, and the boot is where that is cheap
   * to say.
   *
   * ⚠⚠ **That objection was hand-written against a Source nobody had built, and Google Calendar is
   * its first live instance**. Drive's and
   * Gmail's arms rest on *a listing cannot approach 32 MiB, so a response that does is a content
   * response by construction*; `events.list` returns **whole `Event` resources**, so a 2 500-item
   * page needs only ~13 KiB an event to reach the ceiling, and the premise is simply false for it.
   * The answer is the one this paragraph predicted plus one it did not: the **bounded listing is
   * `maxResults: 250`**, written out explicitly in the plugin and never to be raised back to 2 500 to
   * save requests — and because a bound is not a proof, `calendar-api.ts` also raises its **own**
   * error around a listing's `ResponseTooLarge` (`CalendarListingTooLarge`), which its classifier
   * answers `fatal`. That is *placed by call site* spelled the only way this error allows, since a
   * `ResponseTooLarge` carries no URL for a scope function to read.
   *
   * ⚠ **The tooth below is unaffected and is why the plugin keeps both arms.** The synthetic
   * `ResponseTooLarge` handed to a classifier here is bare, so it still has to answer
   * `unretrievable`; what the plugin may do is recognise its *own* wrapper first and answer
   * read-wide for a listing. A Source that answered `unretrievable` for the listing case filed an
   * oversized page as one skipped object — read `completed`, `failedReads` zero, every later
   * container never listed — which is exactly the *object it cannot name* this paragraph refuses,
   * observed rather than theorised.
   */
  #assertClassifierAnswers(sourceType: string, classifier: ErrorClassifier, authKind: SourcePlugin["authKind"]): void {
    const answer = classifier(new Error("registry probe: an error no classifier recognises"));
    if (!answer || !SOURCE_OUTCOME_KINDS.includes(answer.kind)) {
      throw new InvalidSourcePlugin(
        sourceType,
        `its errorClassifier answered ${JSON.stringify(answer)} for an unrecognised error — it must answer with ` +
          "one of the runtime's outcomes, and `fatal` is the honest answer for something it does not know",
      );
    }

    if (apiHostsOf(authKind).length === 0 && authKind.kind !== "directConn" && !bindsHttpOrigin(authKind)) return;
    const tooLarge = classifier(new ResponseTooLarge(MAX_RESPONSE_BYTES));
    if (tooLarge?.kind !== "unretrievable") {
      throw new InvalidSourcePlugin(
        sourceType,
        `its errorClassifier answered ${JSON.stringify(tooLarge)} for the transport's own ResponseTooLarge — that ` +
          "error means one object's content will not fit through this Source at any point in the future, so the " +
          "answer must be `unretrievable`: any other answer either ends every read of the Connection over one " +
          "object (`fatal`) or lets a read that never saw the object stand as evidence it was deleted. Add an " +
          "`error instanceof ResponseTooLarge` arm to the classifier",
      );
    }
  }
}
