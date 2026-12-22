import { accountPlanSchema } from "./billing.js";
import { archiveStatusSchema } from "./slack-history.js";
import { z } from "zod";
import { isoDate, isoTimestamp, nullableIsoTimestamp, wireCount } from "./dashboard-primitives.js";

/**
 * **The Sources screen, on the wire**.
 *
 * `GET /api/dashboard/connections` answers the whole `/` screen in one call. The alternative, one call per widget, was rejected there: the Vault line and
 * the cards are one consistent statement about one moment, and two calls can disagree about it.
 *
 * ## What may appear here is a closed list, and it is short
 *
 * "a health readout that exposes internal state to an ordinary client in detail is
 * harmful and unsafe". So this schema is the enforcement point, not a convenience: it carries the
 * Connection's identity, what Source it is, the account it reaches, its state, the two read
 * timestamps, its file count and the one bit that says a read is happening right now — and nothing
 * else. Never on this wire, in any field. provider error text, HTTP status, SQLSTATE, the Source
 * Runtime's eight-outcome vocabulary, `manifest_version`, or why a refresh job failed (an operator's
 * log line and metric.
 *
 * `reading` is the newest member and the closed list grew for it deliberately. It is not a health readout and
 * carries no vocabulary: it is **one bit about whether work is in flight**, and its absence was a
 * lie a person could see — a Gmail Connection may legitimately read for hours, and a card that says
 * only `last_read_at` is indistinguishable from an idle one for the whole of it.
 *
 * Ids are the exception that proves it. `id` is here because `/sources/:id` and the write routes
 * need it.
 */

/**
 * The two states a Connection can be seen in.
 *
 * A `disconnected` Connection has **no card**: the Source returns to the catalog as not
 * connected, and the row survives only so its Manifest slice can be purged in order. Neither has a
 * `connecting` one: during the flow the
 * person is on the provider's page and comes back to a Connection already `active` or already gone,
 * so the only person a *Connecting…* card ever reached was one who had left. Omitting the members
 * from the wire makes that a property of the contract. the rejected alternative was mirroring
 * all four and letting the SPA filter.
 *
 * One vocabulary, so a row and a screen
 * cannot disagree.
 */
export const DASHBOARD_CONNECTION_STATES = ["active", "needs_reconnect"] as const;

export const dashboardConnectionStateSchema = z.enum(DASHBOARD_CONNECTION_STATES);

export type DashboardConnectionState = z.infer<typeof dashboardConnectionStateSchema>;

/** One card on the Sources screen. */
export const dashboardConnectionSchema = z.object({
  archive_status: archiveStatusSchema.optional(),
  archive_reach: isoDate.nullable().optional(),
  /** Carried for the routes (`/sources/:id`, disconnect), never rendered. */
  id: z.uuid(),
  /** The plugin's catalog key. The SPA keys its icon asset off it; it is never a word on screen. */
  source_type: z.string().min(1),
  /**
   * **What the Source *is*, from the plugin registry** — the card's first line. `Gmail`, `Notion`, `PostgreSQL`. Present on every card, so a card is never
   * without a title.
   *
   * Never a row's value — a `source_type` this build does not register, having no plugin to ask, is
   * named by its catalog key rather than left without a title. Until connector-identity this line was `display_name`, a column filled by
   * three different connect paths, so two cards of one Source type were named by two different
   * rules and the type was on screen only where the row happened to hold a copy of it.
   *
   * ⚠ **Named `source_name` and not `display_name`, which the *catalog* wire uses for the same
   * idea** (`catalogSourceSchema.display_name`). A reader meeting only one of the two would have no
   * way to tell whether it names a type or a Connection; `source_name` says which, and it is the
   * word `dashboardVaultLineSchema` already uses for the Source's name in a sentence.
   */
  source_name: z.string().min(1),
  /**
   * **The account, as a person knows it** — the card's second line.
   * A mailbox address, a workspace name, `<database> @ <host>`, or the name the person typed where
   * the provider names nothing.
   *
   * So no screen re-decides it:
   *
   * 1. `connections.account_label`, if set — written at connect and rewritten at every reconnect,
   *    so a renamed workspace catches up;
   * 2. otherwise `provider_account_id`, **only** where the plugin's display declaration says that
   *    value is readable by a person (the three Google Sources' mailbox addresses);
   * 3. otherwise `null`.
   *
   * Nothing else is a candidate — above all not the Vault folder column, which is
   * frozen at connect and is never rendered on any screen.
   *
   * **`null` means there is genuinely nothing to say**, and it is absent rather than an empty
   * string: a Source that names no account and was asked for no name. A machine key — a Slack team
   * id, a Telegram bot id, a Linear org id — is not an account identity and never appears here; that is what step 2's declaration decides, defaulting to
   * *not readable* so a Source that declared nothing cannot put one on a screen.
   */
  account_label: z.string().min(1).nullable(),
  /**
   * **This Connection reaches its database through an SSH bastion**. `false` for every Connection that is not a database login.
   *
   * It exists so `/sources/:id` can draw the bastion's own panels — the Vault's public key and the
   * SSH user field — without knowing what a route looks like. It used to be an `ssh://` prefix test
   * in the SPA on the served account, which parsed a *display* string for a fact about the
   * connection, and which the account's readability now hides anyway. The server computes it from
   * the route it stored itself, for a Source connected by `direct_connection` and no other.
   */
  via_bastion: z.boolean(),
  state: dashboardConnectionStateSchema,
  tariff_paused: z.boolean().describe("Effective plan pause; false while billing enforcement is disabled. Stored selection is retained."),
  /** A read of this Connection landed. `null` until one has. */
  last_read_at: nullableIsoTimestamp,
  /** A read of this Connection came back `failed`. `null` until one has. */
  last_read_failed_at: nullableIsoTimestamp,
  file_count: wireCount,
  /**
   * **A read covering this Connection is in flight right now**.
   *
   * The gap this closes is a card that cannot be told from an idle one while a read runs for hours. a first Gmail read of a large mailbox is bounded by wall clock (ten minutes. It is **this Connection's** fact: whether its own read job is queued or
   * running, collapsed to the one bit a person can act on.
   * `queued`/`running` is not a distinction anybody renders: with `REFRESH_CONCURRENCY = 4` a
   * Connection can sit queued for minutes, and "we have not started yet" is not a thing to say to
   * somebody waiting for their files.
   *
   * **Derived, never stored**. There is no column and no writer: the server reads
   * job presence off the queue (`platform/queue/coalescing.ts`). So
   * it cannot go stale and it cannot be forgotten by a writer — the two failure modes a
   * `connections.reading` column would have had.
   *
   * `.default(false)` is what makes this additive: it is the newest field on a schema a parallel
   * `apps/web` worktree parses, and a body that predates it parses as *not reading* rather than
   * failing. The default is `false` and not `true` for the same reason every other absence on this
   * wire reads as "nothing is happening".
   */
  reading: z.boolean().default(false),
  /**
   * **What the read now covering this Connection has got through — and nothing it cannot prove**.
   *
   * `reading` alone closed half the gap it was built for.
   *
   * **One nullable object, not five nullable fields.** The five are one statement about one moment,
   * and a client that received `of` without `phase` could render a determinate bar over a listing
   * pass. The nesting makes that unrepresentable.
   *
   * `null` whenever there is nothing current to say, and the list of those is deliberately long: no
   * read in flight, a read waiting for a slot, a read that declined because its
   * quiescence token had not moved, an empty walk, and a read whose numbers have gone stale.
   * **Absence is never "we forgot to compute it"**, and it is never a durable claim either: the
   * server publishes only while a count is moving and gates what it publishes on two independent
   * facts, so a crashed worker cannot leave a lie behind. That is the property the prototype's
   * durable `status = 'syncing'` did not have, at a cost of nine Connections stuck for up to six days.
   *
   * ⚠ **There is no percentage here, and there must never be one.** `done / of` is computable and
   * the moment it is on screen it is a promise about an end time this system cannot make. The two
   * numbers say everything the fraction would and imply nothing extra.
   *
   * `.default(null)` is what makes it additive, by the same discipline that made `reading` additive:
   * a body that predates it parses as *nothing to say*.
   */
  read_progress: z
    .object({
      /**
       * Which of two kinds of work is happening: finding out what exists, or pulling bodies. **Never
       * a step number and never a stage out of N**, and deliberately two words where the Source
       * Runtime has four — `enumerate`, `census` and `diff` are all `listing`, and the runtime's own
       * vocabulary is among the things that may never reach this wire.
       *
       * The split is not cosmetic: it is exactly the line at which a denominator becomes knowable,
       * and exactly the line at which the counter changes what it counts.
       */
      phase: z.enum(["listing", "fetching"]),
      /**
       * How many **Source objects** this read has got through in the current phase — never files
       * (that is `file_count`), never work remaining, never bytes.
       *
       * `null` while a listing pass has counted nothing yet, which is the ordinary state of a Source
       * whose census sorts across the whole Connection before it yields anything. Such a read is
       * alive and says so through `requests`, and inventing a `0` for it would be inventing the one
       * number nobody has.
       */
      done: wireCount.nullable(),
      /**
       * The corpus this read **counted**, when it counted one — never an estimate, never a
       * provider's own `resultSizeEstimate`, never a total across reads.
       *
       * `null` for every walking Source and for the whole of a listing pass, because what a walk did
       * not yield is *unknown* rather than merely unmeasured. Named after the sentence it appears in
       * — `101,080 of 104,220` — which is the only place it is true; `total` was rejected because it
       * is not a total of anything except what this read just listed, and the word invites a client
       * to cache it across reads.
       */
      of: wireCount.nullable(),
      /**
       * Provider responses this read's transport has completed. **The listing phase's only evidence
       * of life**, and the reason a Source whose census yields nothing for twenty minutes does not
       * present as a Connection waiting its turn.
       *
       * It is a liveness number and not a progress number: it counts our calls, not their corpus, so
       * it belongs in a sentence (*"N requests so far"*) and never in a bar.
       */
      requests: wireCount,
      /**
       * The instant any of the numbers above last moved. **Not** when the read started, **not** when
       * the server last wrote, and above all **not a heartbeat** — a writer that refreshed this while
       * nothing progressed would keep the record alive through exactly the failure it exists to
       * expose.
       *
       * Rendered as recency and never as a verdict: v1 ships this number and no stall judgement,
       * because a fixed threshold fires on a legitimate budget pause.
       */
      moved_at: isoTimestamp,
    })
    .nullable()
    .default(null),
  /**
   * ⚠⚠ **What this Connection's archive actually holds, when it holds less than was asked for**.
   *
   *  A person sets a twelve-month
   * horizon; their Slack workspace is on the free plan and serves ninety days; their agent then
   * answers *"there is nothing in Slack about that"* about a conversation that exists. Nothing is
   * broken, no read failed, and the Vault is quietly presenting as complete — which is the one thing
   * this repository has decided it does not do.
   *
   * **Two dates, and never a third field.** `from` is where the archive starts; `requested` is the day
   * the person's own setting asks for. ⚠⚠ **There is no cause here and there must never be one** — not
   * the provider's plan, not a limit, not a boolean saying history is being withheld. We cannot read a
   * workspace's plan (the scope that would answer is deliberately not requested), and a young
   * workspace, a channel the token was invited to last month, and a curtained free plan all produce
   * the same true sentence while needing three different diagnoses, two of which we would get wrong.
   * A guess about somebody's billing, republished by us, is worse than the honest date.
   *
   * **`null` is the ordinary case and says nothing at all.** Sources that cannot measure how far back
   * they reach never send it — which is all of them but Slack — and neither does a Connection whose
   * archive starts where its setting asks it to. It is present only when the two dates differ by more
   * than a day, a tolerance that absorbs the upward snap to a whole UTC day and the once-per-pass
   * clock sample; on a paid workspace with history older than the horizon the two coincide and the
   * card is silent.
   *
   * ⚠ **It is deliberately not `read_progress`.** That record is cleared when a read ends and gated on
   * a live job, so a permanent floor rendered through it would vanish exactly when a person looks at
   * the card. This is a fact about the Connection, and it outlives every read.
   *
   * `.default(null)` for the reason `reading` and `read_progress` carry one: a body that predates the
   * field parses as *nothing to say*.
   */
  coverage: z
    .object({
      /** The oldest day this Connection's archive reaches back to, as a whole UTC day. */
      from: isoDate,
      /** The day the Connection's own configured horizon asks for, computed against the same clock. */
      requested: isoDate,
    })
    .nullable()
    .default(null),
});

export type DashboardConnectionWire = z.infer<typeof dashboardConnectionSchema>;

/**
 * The precedence is computed on the server, in
 * the one place it exists, and the SPA renders `kind` without re-deciding anything.
 *
 * That is the whole point of the shape. The ranking (`needs_reconnect` first, then cold, then a
 * failed read, then the quiet line) encodes two judgements — that cold outranks failure because with
 * nothing running a stale read is evidence of nothing, and that `needs_reconnect` outranks cold
 * because it is true regardless of who is collecting. A client that received four booleans would be
 * re-making both, differently, the first time somebody added a variant.
 *
 * Each variant carries **exactly what its sentence interpolates** and nothing more, so an unused
 * number cannot end up on screen as a trinket. The rejected alternative was one flat object with
 * every count always present, which invites precisely that.
 *
 * The counts come from the server rather than from `connections.length` and a client-side filter.
 */
export const dashboardVaultLineSchema = z.discriminatedUnion("kind", [
  z.object({
    /** `1 of 5 connections needs reconnecting — Jira.` The only variant coloured as a problem. */
    kind: z.literal("needs_reconnect"),
    connection_count: wireCount,
    needs_reconnect_count: wireCount,
    /**
     * The Source's name when **exactly one** Connection needs reconnecting, `null` when more do.
     * Naming one of several would be a small lie in a sentence whose whole job is to be trusted, and
     * "which name is honest to print here" is a decision the server can make once. Rejected: sending
     * every name and letting the SPA choose, which moves that decision into the client.
     */
    source_name: z.string().min(1).nullable(),
  }),
  z.object({
    /**
     * `No computer is collecting your files right now.` The Vault is cold — `vaults.last_pulse_at`
     * outside 3× the pulse interval. Neutral, and carries no numbers because its sentence has none:
     * with nothing running, a count of anything is not evidence.
     */
    kind: z.literal("cold"),
  }),
  z.object({
    /** `We could not read 1 of 5 connections on the last try. We keep trying.` */
    kind: z.literal("read_failed"),
    connection_count: wireCount,
    read_failed_count: wireCount,
  }),
  z.object({
    /**
     * `All 5 sources are connected.` No freshness clause: the Vault-wide *newest data* was removed,
     * not re-sourced  — it moved on a failed read and was shown over a
     * Connection never read, and each card below already carries its own `last_read_at`.
     */
    kind: z.literal("all_connected"),
    connection_count: wireCount,
  }),
]);

export type DashboardVaultLineWire = z.infer<typeof dashboardVaultLineSchema>;

/** The Vault's half of the Sources screen: one ranked line, and the pace the SPA is told to keep. */
export const dashboardVaultSchema = z.object({
  line: dashboardVaultLineSchema,
  /**
   * How often to re-read this screen. Served rather than hardcoded so a fleet and a
   * dashboard slow down together, and taken from the same `pulseIntervalSeconds` config the Device
   * API's `pulse_interval_seconds` comes from — the data cannot change faster than a Device pulses.
   *
   * Deliberately **not** called a pulse. These reads write nothing, above all
   * not `last_pulse_at`. A field named `pulse_*` on this surface would invite exactly the confusion
   * the invariant exists to prevent.
   */
  poll_interval_seconds: z.int().positive(),
});

export type DashboardVaultWire = z.infer<typeof dashboardVaultSchema>;

/**
 * `GET /api/dashboard/connections` — the whole `/` screen. No pagination, as a decision.
 */
export const dashboardConnectionsResponseSchema = z.object({
  plan: accountPlanSchema,
  vault: dashboardVaultSchema,
  connections: z.array(dashboardConnectionSchema),
});

export type DashboardConnectionsResponseWire = z.infer<typeof dashboardConnectionsResponseSchema>;

/**
 * `GET /api/dashboard/connections/:id` — one Connection.
 *
 * An envelope around one object rather than the object itself, so pass 2 adds `config_schema`
 * beside it without reshaping a response
 * the SPA already parses. The field is **absent** here rather than stubbed as `null`.
 */
export const dashboardConnectionDetailResponseSchema = z.object({
  connection: dashboardConnectionSchema,
});

export type DashboardConnectionDetailResponseWire = z.infer<typeof dashboardConnectionDetailResponseSchema>;

/**
 * **The body of `POST /api/dashboard/connections/:id/disconnect`: empty, and strict about it**.
 *
 * Disconnecting deletes the files the Source exported — always. Not a default, not a preference:
 * it is what the action *is* (user, 2026-08-05, overruling a recommended keep/delete choice), which
 * leaves the dialog a confirmation rather than a form. `z.strictObject` is how that decision is
 * written into the contract: a client that sends `{ keep_files: true }` gets a `validation_failed`
 * rather than a silent shrug, and the day someone re-proposes the flag they will find this line
 * rather than an empty `z.object` that never minded.
 */
export const disconnectConnectionRequestSchema = z.strictObject({});

export type DisconnectConnectionRequestWire = z.infer<typeof disconnectConnectionRequestSchema>;

// ⚠ **The response lives in `connections.ts` as `disconnectResponseSchema`.** This file used to
// carry a `{disconnected: true}` acknowledgement, on the argument that a failure is an error
// envelope so the only value the body can carry is `true`. That argument survives — the SPA still
// reads nothing out of it and still refetches rather than patching its cache  — but the
// connect path had built the same route answering what became of the *grant*
// (`provider_grant_remains`, `provider_permissions_url`), and when the two efforts collapsed into
// one handler that is the answer that survived. Two schemas for one body is the drift a single
// contract package exists to prevent.
