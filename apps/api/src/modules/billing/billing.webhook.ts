import { Controller, Logger, Post, Req, Res } from "@nestjs/common";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { Public } from "../../platform/http/public.decorator.js";
import { reportHttpError } from "../../platform/http/http-request-log.js";
import { BillingService } from "./billing.service.js";
import {
  billingAccounts,
  billingCheckouts,
  billingCustomers,
  billingInbox,
  billingPaddleTransactions,
  billingSubscriptions,
  retiredBillingIdentities,
} from "./billing.table.js";
export const PADDLE_WEBHOOK_PATH = "/api/billing/paddle/webhook";
export function authenticPaddleSignature(
  bytes: Buffer,
  signature: string | undefined,
  secret: string,
  now = Date.now(),
): boolean {
  if (!signature) return false;
  const parts = signature.split(";").map((p) => p.trim());
  const timestamps = parts.filter((p) => p.startsWith("ts="));
  const hashes = parts.filter((p) => p.startsWith("h1="));
  if (
    timestamps.length !== 1 ||
    hashes.length === 0 ||
    parts.length !== timestamps.length + hashes.length ||
    !/^ts=\d+$/.test(timestamps[0]!)
  )
    return false;
  const timestamp = timestamps[0]!.slice(3);
  if (
    !Number.isSafeInteger(Number(timestamp)) ||
    Math.abs(now - Number(timestamp) * 1000) > 5000
  )
    return false;
  if (hashes.some((h) => !/^h1=[0-9a-f]{64}$/.test(h))) return false;
  const expected = createHmac("sha256", secret)
    .update(timestamp + ":")
    .update(bytes)
    .digest();
  return hashes.some((h) =>
    timingSafeEqual(expected, Buffer.from(h.slice(3), "hex")),
  );
}
const envelope = z.object({
  event_id: z.string().regex(/^evt_[a-z0-9]{26}$/),
  event_type: z.string().max(100),
  occurred_at: z.iso.datetime(),
  data: z.object({
    id: z.string().max(80),
    customer_id: z.string().max(80).nullable().optional(),
  }),
});
const supported =
  /^(subscription\.(created|updated|activated|canceled|paused|resumed|past_due|trialing)|transaction\.(created|updated|completed|paid|payment_failed|past_due|canceled)|adjustment\.(created|updated))$/;
interface Request {
  body: unknown;
  headers: Record<string, string | undefined>;
}
interface Response {
  status(code: number): Response;
  setHeader(name: string, value: string): void;
  json(body: unknown): void;
}
@Controller(PADDLE_WEBHOOK_PATH)
export class PaddleWebhookController {
  readonly #logger = new Logger(PaddleWebhookController.name);
  constructor(readonly billing: BillingService) {}
  @Post()
  @Public(
    "Paddle authenticates exact raw bytes with the configured platform-only endpoint secret",
  )
  async receive(
    @Req() request: Request,
    @Res() response: Response,
  ): Promise<void> {
    response.setHeader("Cache-Control", "no-store");
    const b = this.billing.config.config.billing;
    const bytes = request.body;
    if (
      !this.billing.config.config.billingEnabled ||
      !b.environment ||
      !b.webhookSecret ||
      !Buffer.isBuffer(bytes) ||
      !authenticPaddleSignature(
        bytes,
        request.headers["paddle-signature"],
        b.webhookSecret,
      )
    ) {
      response
        .status(401)
        .json({ error: "unauthorized", message: "Invalid webhook signature" });
      return;
    }
    if (
      !(request.headers["content-type"] ?? "")
        .split(";")[0]
        ?.trim()
        .match(/^application\/(json|[^ ]+\+json)$/)
    ) {
      response
        .status(400)
        .json({ error: "validation_failed", message: "JSON required" });
      return;
    }
    let event: z.infer<typeof envelope>;
    try {
      event = envelope.parse(JSON.parse(bytes.toString("utf8")));
    } catch {
      response
        .status(400)
        .json({ error: "validation_failed", message: "Malformed webhook" });
      return;
    }
    const digest = createHash("sha256").update(bytes).digest("hex");
    const environment = b.environment;
    const db = this.billing.database.db;
    try {
      const accountId = await db.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`billing-event:${environment}:${event.event_id}`},0))`,
        );
        const [existing] = await tx
          .select()
          .from(billingInbox)
          .where(
            and(
              eq(billingInbox.environment, environment),
              eq(billingInbox.eventId, event.event_id),
            ),
          );
        if (existing) {
          if (existing.digest !== digest) {
            await tx
              .update(billingInbox)
              .set({ conflict: true })
              .where(
                and(
                  eq(billingInbox.environment, environment),
                  eq(billingInbox.eventId, event.event_id),
                ),
              );
            this.billing.metrics.billingOutcome("ownership", "unresolved");
            this.#logger.error("billing webhook duplicate digest conflict");
          }
          return null;
        }
        let customerId = event.data.customer_id ?? null;
        if (!customerId && event.event_type.startsWith("customer."))
          customerId = event.data.id;
        if (!customerId) {
          const [payment] = await tx
            .select({ customerId: billingPaddleTransactions.customerId })
            .from(billingPaddleTransactions)
            .where(
              and(
                eq(billingPaddleTransactions.environment, environment),
                eq(billingPaddleTransactions.id, event.data.id),
              ),
            );
          customerId = payment?.customerId ?? null;
        }
        const [retired] = await tx
          .select()
          .from(retiredBillingIdentities)
          .where(
            and(
              eq(retiredBillingIdentities.environment, environment),
              inArray(retiredBillingIdentities.externalId, [
                event.data.id,
                ...(customerId ? [customerId] : []),
              ]),
            ),
          );
        const [customer] = customerId
          ? await tx
              .select()
              .from(billingCustomers)
              .where(
                and(
                  eq(billingCustomers.environment, environment),
                  eq(billingCustomers.customerId, customerId),
                ),
              )
          : [];
        if (customer)
          await tx.execute(
            sql`select pg_advisory_xact_lock(hashtextextended(${`billing-account:${customer.accountId}`},0))`,
          );
        await tx
          .insert(billingInbox)
          .values({
            environment,
            eventId: event.event_id,
            eventType: event.event_type,
            occurredAt: new Date(event.occurred_at),
            entityId: event.data.id,
            customerId,
            digest,
            phase: retired
              ? "retired"
              : !supported.test(event.event_type)
                ? "ignored"
                : customer
                  ? "pending"
                  : "quarantined",
          });
        if (retired) {
          this.#logger.warn(
            "billing event for retired identity requires operator inspection",
          );
          return null;
        }
        if (customer && supported.test(event.event_type)) {
          await tx
            .insert(billingAccounts)
            .values({
              accountId: customer.accountId,
              generation: 1,
              reconciliationRequested: true,
            })
            .onConflictDoUpdate({
              target: billingAccounts.accountId,
              set: {
                generation: sql`${billingAccounts.generation}+1`,
                reconciliationRequested: true,
              },
            });
          return customer.accountId;
        }
        return null;
      });
      this.billing.metrics.billingOutcome("webhook", "success");
      response.status(200).json({ received: true });
      if (accountId && this.billing.queues.isConfigured)
        void this.billing.queues
          .queue("billing")
          .add(
            "reconcile",
            { accountId },
            {
              jobId: `account-${accountId}`,
              removeOnComplete: true,
              removeOnFail: true,
            },
          )
          .catch(() =>
            this.#logger.warn("billing inbox committed; queue retry deferred"),
          );
    } catch (error) {
      reportHttpError(request, error, 503, "internal_error");
      this.billing.metrics.billingOutcome("webhook", "failure");
      response
        .status(503)
        .json({
          error: "internal_error",
          message: "Webhook receipt unavailable",
        });
    }
  }
}
