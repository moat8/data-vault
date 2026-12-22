import { MetricsService } from "../../platform/metrics/metrics.service.js";
import { Injectable } from "@nestjs/common";
import { and, eq, gt, gte, sql } from "drizzle-orm";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { ConfigService } from "../../platform/config/config.service.js";
import { DatabaseService } from "../../platform/db/database.module.js";
import {
  FetchHttpTransport,
  HttpResponseError,
  type HttpTransport,
} from "../ingestion/transport.js";
import { billingRequestBudget } from "./billing.table.js";

export const paddleId = (prefix: string) =>
  z.string().regex(new RegExp(`^${prefix}_[a-z0-9]{26}$`));
export const minorUnits = z
  .string()
  .regex(/^\d+$/)
  .transform((value) => BigInt(value));
const period = z.object({
  starts_at: z.iso.datetime(),
  ends_at: z.iso.datetime(),
}).refine(value => Date.parse(value.ends_at) > Date.parse(value.starts_at), "Period must end after it starts");
const unitPrice = z.object({ amount: minorUnits, currency_code: z.string().regex(/^[A-Z]{3}$/) });
const priceOverrides = z.array(z.object({
  country_codes: z.array(z.string().regex(/^[A-Z]{2}$/)),
  unit_price: unitPrice,
}));
const trialPeriod = z.object({
  interval: z.enum(["day", "week", "month", "year"]),
  frequency: z.number().int().min(1).max(999),
  requires_payment_method: z.boolean().default(true),
  unit_price: unitPrice.nullable().optional(),
  unit_price_overrides: priceOverrides.optional(),
});
const price = z.object({
  id: paddleId("pri"),
  product_id: paddleId("pro"),
  status: z.string(),
  billing_cycle: z
    .object({
      interval: z.enum(["month", "year"]),
      frequency: z.number().int(),
    })
    .nullable(),
  trial_period: trialPeriod.nullable(),
  unit_price: z.object({ amount: minorUnits, currency_code: z.string() }),
  tax_mode: z.enum(["external", "internal", "account_setting", "location"]).optional(),
  unit_price_overrides: z.array(z.object({
    country_codes: z.array(z.string().regex(/^[A-Z]{2}$/)),
    unit_price: z.object({amount: minorUnits, currency_code: z.string().regex(/^[A-Z]{3}$/)}),
  })).optional(),
  quantity: z.object({ minimum: z.number().int(), maximum: z.number().int() }),
});
export const paddlePriceSchema = price;
/** Only free, payment-method-required trials without trial price overrides are supported. */
export function supportedTrial(value: z.infer<typeof trialPeriod> | null): boolean {
  return value === null || (value.requires_payment_method && value.unit_price == null &&
    (value.unit_price_overrides?.length ?? 0) === 0);
}
export const paddlePricingPreviewSchema = z.object({
  currency_code: z.string().regex(/^[A-Z]{3}$/),
  address: z.object({country_code: z.string().regex(/^[A-Z]{2}$/), postal_code: z.string().nullable()}).nullable(),
  discount_id: z.string().nullable(),
  details: z.object({line_items: z.array(z.object({
    price, quantity: z.number().int(),
    totals: z.object({subtotal: minorUnits, discount: minorUnits, tax: minorUnits, total: minorUnits}),
    formatted_totals: z.object({subtotal: z.string().min(1)}),
  }))}),
});
export const paddleTransactionSchema = z.object({
  id: paddleId("txn"),
  customer_id: paddleId("ctm").nullable(),
  subscription_id: paddleId("sub").nullable(),
  status: z.string(),
  origin: z.string(),
  collection_mode: z.string(),
  currency_code: z.string(),
  discount_id: z.string().nullable(),
  billing_period: period.nullable(),
  custom_data: z.object({ moat8_operation: z.string().optional() }).nullable(),
  created_at: z.iso.datetime(),
  updated_at: z.iso.datetime(),
  items: z.array(
    z.object({
      price,
      quantity: z.number().int(),
      proration: z.unknown().nullable(),
    }),
  ),
  details: z.object({
    totals: z.object({
      total: minorUnits,
      grand_total: minorUnits,
      balance: minorUnits,
      discount: minorUnits,
      credit: minorUnits.optional(),
      credit_to_balance: minorUnits.optional(),
      currency_code: z.string(),
    }),
    adjusted_totals: z
      .object({
        subtotal: minorUnits,
        tax: minorUnits,
        total: minorUnits,
        currency_code: z.string(),
      })
      .optional(),
    line_items: z.array(
      z.object({
        id: z.string(),
        price_id: z.string(),
        quantity: z.number().int(),
        totals: z.object({
          subtotal: minorUnits,
          discount: minorUnits,
          tax: minorUnits,
          total: minorUnits,
        }),
      }),
    ),
  }),
  payments: z.array(
    z.object({
      status: z.string(),
      amount: minorUnits,
      captured_at: z.iso.datetime().nullable(),
    }),
  ),
});
export type PaddleTransaction = z.infer<typeof paddleTransactionSchema>;
export const paddleSubscriptionSchema = z.object({
  id: paddleId("sub"),
  customer_id: paddleId("ctm"),
  status: z.string(),
  collection_mode: z.string(),
  discount: z.unknown().nullable(),
  current_billing_period: period.nullable(),
  scheduled_change: z
    .object({ action: z.string(), effective_at: z.iso.datetime() })
    .nullable(),
  created_at: z.iso.datetime(),
  updated_at: z.iso.datetime(),
  items: z.array(
    z.object({
      price,
      quantity: z.number().int(),
      trial_dates: period.nullable(),
    }),
  ),
});
export type PaddleSubscription = z.infer<typeof paddleSubscriptionSchema>;
export const paddleAdjustmentSchema = z.object({
  id: paddleId("adj"),
  transaction_id: paddleId("txn"),
  customer_id: paddleId("ctm"),
  subscription_id: paddleId("sub").nullable(),
  action: z.string(),
  status: z.string(),
  type: z.string(),
  currency_code: z.string(),
  updated_at: z.iso.datetime(),
  items: z.array(
    z.object({
      item_id: z.string(),
      type: z.string(),
      amount: minorUnits.nullable(),
      totals: z.object({
        subtotal: minorUnits,
        tax: minorUnits,
        total: minorUnits,
      }),
    }),
  ),
  totals: z.object({
    subtotal: minorUnits,
    tax: minorUnits,
    total: minorUnits,
  }),
});
export type PaddleAdjustment = z.infer<typeof paddleAdjustmentSchema>;
export class PaddleUnavailable extends Error {
  constructor(
    readonly unknownOutcome: boolean,
    readonly status?: number,
    readonly retryAfterSeconds = 5,
    readonly code?: string,
  ) {
    super("Billing provider unavailable");
  }
}

/** One transport and deployment-wide budget for HTTP, workers and operator commands. */
@Injectable()
export class PaddleClient {
  readonly #config: ConfigService;
  readonly #db: DatabaseService;
  #transport: HttpTransport | undefined;
  #fixtureOrigin: string | undefined;
  constructor(
    config: ConfigService,
    db: DatabaseService,
    readonly metrics: MetricsService,
  ) {
    this.#config = config;
    this.#db = db;
  }
  // Test fixture injection is not an environment setting and cannot be selected by an HTTP caller.
  useFixture(transport: HttpTransport, origin: string): void {
    if (!this.#config.config.isDevelopment)
      throw new Error("fixture requires development");
    this.#transport = transport;
    this.#fixtureOrigin = origin;
  }
  get environment(): "sandbox" | "live" {
    if (!this.#config.config.billingEnabled) throw new PaddleUnavailable(false);
    const value = this.#config.config.billing.environment;
    if (!value) throw new PaddleUnavailable(false);
    return value;
  }
  async request(
    method: "GET" | "POST" | "PATCH",
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    if (!this.#config.config.billingEnabled) throw new PaddleUnavailable(false);
    const origin =
      this.#fixtureOrigin ??
      (this.environment === "sandbox"
        ? "https://sandbox-api.paddle.com"
        : "https://api.paddle.com");
    const url = new URL(path, origin);
    if (url.origin !== origin || !path.startsWith("/"))
      throw new Error("Invalid Paddle path");
    this.#transport ??= new FetchHttpTransport({
      allowedHosts: [url.host],
      allowedOrigin: origin,
      // Paddle's HTTPS origin is fixed; local VPN/mesh DNS may return non-public addresses.
      validateResolvedAddresses: false,
      defaultTimeoutMs: 15_000,
      maxResponseBytes: 2 * 1024 * 1024,
      authorize: (request) => ({
        ...request,
        headers: {
          ...request.headers,
          Authorization: `Bearer ${this.#config.config.billing.apiKey}`,
          "Paddle-Version": "1",
          "Content-Type": "application/json",
        },
      }),
    });
    for (let attempt = 0; attempt < (method === "GET" ? 3 : 1); attempt++) {
      const budgetId = await this.#reserve();
      try {
        const response = await this.#transport.send({
          method,
          url: url.href,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }).catch((error: unknown) => {
          if (error instanceof HttpResponseError) return error.response;
          throw error;
        });
        let code: string | undefined;
        if (response.status < 200 || response.status >= 300) {
          try {
            code = z.object({
              error: z.object({
                type: z.literal("request_error"),
                code: z.string().max(128).regex(/^[a-z][a-z0-9_]*$/),
              }),
            }).safeParse(await response.json()).data?.error.code;
          } catch {
            // A proxy or malformed body is not provider refusal evidence.
          }
        }
        if (response.status === 429)
          throw new PaddleUnavailable(
            false,
            429,
            Math.min(
              86400,
              Math.max(1, Number(response.headers["retry-after"]) || 5),
            ),
            code,
          );
        if (response.status >= 500)
          throw new PaddleUnavailable(method !== "GET", response.status, 5, code);
        if (response.status < 200 || response.status >= 300)
          throw new PaddleUnavailable(false, response.status, 5, code);
        return await response.json();
      } catch (error) {
        const failure =
          error instanceof PaddleUnavailable
            ? error
            : new PaddleUnavailable(method !== "GET");
        if (
          method !== "GET" ||
          attempt === 2 ||
          (failure.status !== undefined && failure.status < 500)
        )
          throw failure;
        await this.#db.db
          .update(billingRequestBudget)
          .set({ completed: true })
          .where(eq(billingRequestBudget.id, budgetId));
        await new Promise((resolve) =>
          setTimeout(
            resolve,
            Math.max(
              failure.status === 429
                ? failure.retryAfterSeconds * 1000
                : 250 * 2 ** attempt,
              250,
            ) +
              Math.random() * 100,
          ),
        );
      } finally {
        await this.#db.db
          .update(billingRequestBudget)
          .set({ completed: true })
          .where(eq(billingRequestBudget.id, budgetId));
      }
    }
    throw new PaddleUnavailable(false);
  }
  async get<T>(path: string, schema: z.ZodType<T>): Promise<T> {
    const result = await this.request("GET", path);
    const parsed = z.object({data: schema}).safeParse(result);
    if (!parsed.success) throw new PaddleUnavailable(false);
    return parsed.data.data;
  }
  async list<T>(
    path: string,
    schema: z.ZodType<T>,
    progress?: {
      resume?: { next: string | null; items: unknown[] };
      page: (next: string | null, items: readonly T[]) => Promise<void>;
    },
  ): Promise<T[]> {
    const collected: T[] =
      progress?.resume?.items.map((item) => schema.parse(item)) ?? [];
    const seen = new Set<string>();
    let next: string | null = progress?.resume ? progress.resume.next : path;
    while (next) {
      if (seen.has(next)) throw new PaddleUnavailable(false);
      seen.add(next);
      let response: z.infer<ReturnType<typeof envelope>>;
      try {
        response = envelope(schema).parse(await this.request("GET", next));
      } catch (error) {
        throw error instanceof PaddleUnavailable
          ? error
          : new PaddleUnavailable(false);
      }
      collected.push(...(response.data as T[]));
      const pagination = response.meta?.pagination;
      if (pagination?.has_more && !pagination.next)
        throw new PaddleUnavailable(false);
      if (pagination?.has_more && pagination.next) {
        const target = new URL(
          pagination.next,
          this.#fixtureOrigin ??
            (this.environment === "sandbox"
              ? "https://sandbox-api.paddle.com"
              : "https://api.paddle.com"),
        );
        const expected =
          this.#fixtureOrigin ??
          (this.environment === "sandbox"
            ? "https://sandbox-api.paddle.com"
            : "https://api.paddle.com");
        if (target.origin !== expected) throw new PaddleUnavailable(false);
        next = target.pathname + target.search;
      } else next = null;
      if (progress) await progress.page(next, collected);
    }
    return collected;
  }
  async #reserve(): Promise<string> {
    const id = randomUUID();
    const now = new Date();
    const environment = this.environment;
    return this.#db.db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`billing-budget:${environment}`},0))`,
      );
      const recent = await tx
        .select({
          id: billingRequestBudget.id,
          lease: billingRequestBudget.leaseUntil,
          completed: billingRequestBudget.completed,
        })
        .from(billingRequestBudget)
        .where(
          and(
            eq(billingRequestBudget.environment, environment),
            gte(
              billingRequestBudget.startedAt,
              new Date(now.getTime() - 60_000),
            ),
          ),
        );
      if (
        recent.length >= 180 ||
        recent.filter((r) => !r.completed && r.lease > now).length >= 2
      ) {
        this.metrics.billingOutcome("provider_budget", "pending");
        throw new PaddleUnavailable(false, 429, 1);
      }
      await tx
        .delete(billingRequestBudget)
        .where(
          sql`${billingRequestBudget.startedAt} < ${new Date(now.getTime() - 120_000)}`,
        );
      await tx.insert(billingRequestBudget).values({
        id,
        environment,
        startedAt: now,
        leaseUntil: new Date(now.getTime() + 20_000),
      });
      return id;
    });
  }
}
function envelope<T>(schema: z.ZodType<T>) {
  return z.object({
    data: z.array(schema),
    meta: z.object({
      pagination: z.object({
        has_more: z.boolean(),
        next: z.string().nullable(),
      }),
    }),
  });
}
