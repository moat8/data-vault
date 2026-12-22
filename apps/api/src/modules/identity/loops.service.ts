import { createHash } from "node:crypto";
import { APP_BASE_PATH } from "@moat8/contract";
import { Injectable, Logger } from "@nestjs/common";
import type { TransactionalKind } from "../../platform/config/config.schema.js";
import { ConfigService } from "../../platform/config/config.service.js";
import { safeErrorForLog } from "../../platform/http/safe-error.js";

export type { TransactionalKind };

/** The events that start a Loops workflow of tips and offers; what each one mails is Loops'. */
export type LifecycleEvent = "reminder_connect_source" | "reminder_add_device" | "free_limit_reached";

const CONTACT_UPDATE_URL = "https://app.loops.so/api/v1/contacts/update";
const TRANSACTIONAL_URL = "https://app.loops.so/api/v1/transactional";
const EVENTS_URL = "https://app.loops.so/api/v1/events/send";
const DELETE_URL = "https://app.loops.so/api/v1/contacts/delete";
const REQUEST_TIMEOUT_MS = 5_000;

/** Whom a call is about: the address goes to Loops, the Account id only into our own log. */
interface Contact {
  readonly accountId: string;
  readonly email: string;
}

interface LoopsRequest {
  readonly url: string;
  readonly method: "POST" | "PUT";
  readonly body: Readonly<Record<string, string | boolean | Readonly<Record<string, string>>>>;
  /** Built inside `#send`'s guard, so that even a key that cannot be built is a `false`, never a rejection. */
  readonly idempotencyKey?: () => string;
}

/**
 * **Lifecycle email through Loops**. Loops
 * only renders; when to mail whom is decided on this side, by the callers of the three calls below.
 *
 * - **`notice(kind, …)` — service notices**, each a Loops *transactional* template named by its ID
 *   (`LOOPS_TX_*`). The Welcome (`signedUp`) and Pro-active (`subscriptionStarted`, sent by the
 *   billing sweep [`billing/payment-announcements.service.ts`]) are two of them.
 * - **`event(name, …)` — tips and offers**: an event that starts a Loops workflow, whose mails are
 *   edited there, not here. That an opted-out person gets none rests on two things, not one: the
 *   contact's `subscribed` flag, which `signedUp` sets from the sign-up choice, **and** callers never
 *   sending an event for an Account that opted out — Loops' events endpoint creates a contact it
 *   does not know as subscribed, so an event after a failed sign-up upsert would subscribe them.
 * - **The contact itself**: `signedUp` upserts it, `deleted` removes it with the Account.
 *
 * **What leaves this process:** the address, the notice (as its template ID) or event name, the
 * subscribed flag, and `appUrl` — nothing else. `appUrl` is our own app's address
 * (`PUBLIC_ORIGIN` + `APP_BASE_PATH`), the same for everybody in an environment and nothing about the
 * person: one Loops team serves dev and prod, so every link in a mail is built from it
 * (`{DATA_VARIABLE:appUrl}` in a template, `{EVENT_PROPERTY:appUrl}` in a workflow), never typed into
 * Loops. Never the Account id: a notice's `Idempotency-Key` is a hash of it. The log is the other way
 * round: the Account id, never the address.
 *
 * - **Off unless configured.** Without `LOOPS_API_KEY` each call returns at its first line; a notice
 *   whose template ID is unset, or a notice or event with no `PUBLIC_ORIGIN` to link to (a development
 *   boot — the sign-in link builders refuse the same way), answers `false` and says so in the log.
 * - **Never decides anything else.** No call rejects: a Loops that is down or refusing costs a log
 *   line, never a session, a sweep or a deletion.
 *
 * ponytail: one try, no queue — a sweep retries what answered `false`, but the sign-up's contact
 * upsert and Welcome are not retried, so a Loops outage then loses that one welcome mail (or, on
 * delete, leaves that one contact behind); move them onto BullMQ if that starts to matter.
 */
@Injectable()
export class LoopsService {
  readonly #logger = new Logger(LoopsService.name);
  readonly #apiKey: string | undefined;
  readonly #templates: Partial<Record<TransactionalKind, string>>;
  /** `undefined` only on a development boot without `PUBLIC_ORIGIN`, which is required everywhere else. */
  readonly #appUrl: string | undefined;

  constructor(config: ConfigService) {
    this.#apiKey = config.config.loopsApiKey;
    this.#templates = config.config.loopsTransactional;
    const origin = config.config.publicOrigin;
    this.#appUrl = origin ? `${origin.replace(/\/$/, "")}${APP_BASE_PATH}` : undefined;
  }

  /**
   * A new Account: its contact upserted — `subscribed` unless it opted out of tips and offers at
   * sign-up — and then the Welcome notice. The upsert first, so the contact carries the choice before
   * anything is mailed; but its failure does not stop the Welcome, a service notice owed either way.
   * Resolves once both have settled; never rejects.
   */
  async signedUp(input: Contact & { readonly tipsOptedOut: boolean }): Promise<void> {
    await this.#send(
      { url: CONTACT_UPDATE_URL, method: "PUT", body: { email: input.email, subscribed: !input.tipsOptedOut } },
      "contact upsert",
      input.accountId,
    );
    await this.notice("welcome", { accountId: input.accountId, email: input.email, now: new Date() });
  }

  /**
   * Sends `kind`'s template to the address. Resolves to whether Loops took it, so a sweep knows
   * whether it is still owed; never rejects.
   *
   * The `Idempotency-Key` is built here, never by a caller: the hex SHA-256 of
   * `<kind>:<accountId>:<UTC day of now>`. A retry the same day — after a timeout that Loops did in
   * fact deliver — is answered 409 instead of mailed twice, and 409 counts as taken.
   */
  async notice(kind: TransactionalKind, input: Contact & { readonly now: Date }): Promise<boolean> {
    if (this.#apiKey === undefined) return false;
    const transactionalId = this.#templates[kind];
    if (transactionalId === undefined) {
      this.#logger.warn(`loops: notice ${kind} for ${input.accountId} not sent: no template ID configured`);
      return false;
    }
    const appUrl = this.#appUrlFor(`notice ${kind}`, input.accountId);
    if (appUrl === undefined) return false;
    return this.#send(
      {
        url: TRANSACTIONAL_URL,
        method: "POST",
        body: { transactionalId, email: input.email, dataVariables: { appUrl } },
        idempotencyKey: () => idempotencyKey(kind, input.accountId, input.now),
      },
      `notice ${kind}`,
      input.accountId,
    );
  }

  /**
   * Sends `name` for the address. Resolves to whether Loops took it; never rejects.
   *
   * ⚠ Never for an Account that opted out of tips and offers: Loops creates a contact it does not
   * know as subscribed, so the caller — not this method — is what keeps an opted-out person out of
   * the workflow when their sign-up upsert never reached Loops.
   */
  async event(name: LifecycleEvent, input: Contact): Promise<boolean> {
    if (this.#apiKey === undefined) return false;
    const appUrl = this.#appUrlFor(`event ${name}`, input.accountId);
    if (appUrl === undefined) return false;
    return this.#send(
      { url: EVENTS_URL, method: "POST", body: { email: input.email, eventName: name, eventProperties: { appUrl } } },
      `event ${name}`,
      input.accountId,
    );
  }

  /**
   * The Pro-active notice — a trial or a first payment, the fact only: no amount, plan or currency. Resolves to whether Loops took it, so the sweep knows whether it is still owed;
   * never rejects.
   */
  async subscriptionStarted(input: Contact): Promise<boolean> {
    return this.notice("proActive", { accountId: input.accountId, email: input.email, now: new Date() });
  }

  /**
   * Deletes the Account's contact, by the address it signed up with. Resolves once settled; never
   * rejects.
   *
   * ponytail: the address is the Account's *current* one — if Google's email refresh changed it after
   * signup, the contact under the old address is not found and stays; keep the address Loops was
   * given on the Account if that ever matters.
   */
  async deleted(input: Contact): Promise<void> {
    await this.#send({ url: DELETE_URL, method: "POST", body: { email: input.email } }, "contact delete", input.accountId);
  }

  /** Whether a key is configured at all; without one every call is a no-op. */
  get isConfigured(): boolean {
    return this.#apiKey !== undefined;
  }

  /**
   * The link a mail may carry, or `undefined` and a warning: like the sign-in link builders, nothing
   * is sent without `PUBLIC_ORIGIN` rather than a mail whose links go nowhere.
   */
  #appUrlFor(what: string, accountId: string): string | undefined {
    if (this.#appUrl === undefined) this.#logger.warn(`loops: ${what} for ${accountId} not sent: no PUBLIC_ORIGIN to link to`);
    return this.#appUrl;
  }

  /** `true` when Loops answered 2xx, or 409 to an `Idempotency-Key` it has already taken. */
  async #send(request: LoopsRequest, what: string, accountId: string): Promise<boolean> {
    if (this.#apiKey === undefined) return false;
    try {
      const headers: Record<string, string> = { authorization: `Bearer ${this.#apiKey}`, "content-type": "application/json" };
      if (request.idempotencyKey !== undefined) headers["idempotency-key"] = request.idempotencyKey();
      const response = await fetch(request.url, {
        method: request.method,
        headers,
        body: JSON.stringify(request.body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      await response.body?.cancel();
      const taken = response.ok || (request.idempotencyKey !== undefined && response.status === 409);
      // The Account id, never the address: this log is ours, the address is theirs.
      if (!taken) this.#logger.warn(`loops: ${what} for ${accountId} refused with ${response.status}`);
      return taken;
    } catch (error) {
      this.#logger.warn({ operation: "loops_request_failed", action: what, account_id: accountId, ...safeErrorForLog(error) });
      return false;
    }
  }
}

/** What Loops dedupes a notice by — one per kind, Account and UTC day — without learning the Account id. */
function idempotencyKey(kind: TransactionalKind, accountId: string, now: Date): string {
  return createHash("sha256").update(`${kind}:${accountId}:${now.toISOString().slice(0, 10)}`).digest("hex");
}
