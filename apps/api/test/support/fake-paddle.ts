import { createServer } from "node:http";
import { listenOnEphemeralPort } from "./ephemeral-server.js";

export interface FakePaddle {
  url: string;
  requests: {
    method: string;
    path: string;
    body: Record<string, unknown> | undefined;
  }[];
  transactions: Map<string, Record<string, any>>;
  subscriptions: Map<string, Record<string, any>>;
  adjustments: Map<string, Record<string, any>[]>;
  history: Map<string, Record<string, any>[]>;
  customers: Map<string, Record<string, any>>;
  prices: Map<string, Record<string, any>>;
  locations: Map<string, {currency: string; monthly: string; yearly: string; tax?: string}>;
  ipLocations: Map<string, string>;
  productId: string;
  monthlyPriceId: string;
  yearlyPriceId: string;
  faults: ({
    path: string;
    kind: "lose_response" | "malformed_response" | "unavailable" | "forbidden";
  } | { path: string; kind: "error"; status: number; body: unknown })[];
  pageSize: number;
  complete(id: string, period?: { starts_at: string; ends_at: string }): string;
  adjustment(
    transactionId: string,
    action: string,
    amount: string,
    status?: string,
  ): string;
  close(): Promise<void>;
}
/** Selected documented/observed wire facts only. Disputes used here are explicitly synthetic. */
export async function startFakePaddle(): Promise<FakePaddle> {
  let sequence = 0;
  const id = (prefix: string) =>
    `${prefix}_${String(++sequence).padStart(26, "0")}`;
  const productId = id("pro"),
    monthlyPriceId = id("pri"),
    yearlyPriceId = id("pri");
  const now = () => new Date().toISOString();
  const price = (priceId: string) => fake.prices.get(priceId) ?? ({
    id: priceId,
    product_id: productId,
    status: "active",
    billing_cycle: {
      interval: priceId === monthlyPriceId ? "month" : "year",
      frequency: 1,
    },
    trial_period: null,
    unit_price: {
      amount: priceId === monthlyPriceId ? "1000" : "10000",
      currency_code: "USD",
    },
    tax_mode: "external",
    unit_price_overrides: [],
    quantity: { minimum: 1, maximum: 1 },
  });
  const fake: FakePaddle = {
    url: "",
    requests: [],
    transactions: new Map(),
    subscriptions: new Map(),
    adjustments: new Map(),
    history: new Map(),
    customers: new Map(),
    prices: new Map(),
    locations: new Map([
      ["US", {currency: "USD", monthly: "1000", yearly: "10000"}],
      ["DE", {currency: "EUR", monthly: "850", yearly: "8500"}],
      ["JP", {currency: "JPY", monthly: "1500", yearly: "15000"}],
    ]),
    ipLocations: new Map(),
    productId,
    monthlyPriceId,
    yearlyPriceId,
    faults: [],
    pageSize: 200,
    complete(transactionId, period) {
      const t = fake.transactions.get(transactionId)!;
      const subId = t.subscription_id ?? id("sub");
      const billingPeriod = period ?? {
        starts_at: now(),
        ends_at: new Date(Date.now() + 30 * 86400_000).toISOString(),
      };
      const trial = t.items[0].price.trial_period !== null;
      Object.assign(t, {
        status: "completed",
        subscription_id: subId,
        billing_period: billingPeriod,
        updated_at: now(),
        payments: trial ? [] : [
          {
            status: "captured",
            amount: t.details.totals.grand_total,
            captured_at: now(),
          },
        ],
      });
      t.details.totals.balance = "0";
      const subscription = {
        id: subId,
        customer_id: t.customer_id,
        status: trial ? "trialing" : "active",
        collection_mode: "automatic",
        discount: null,
        current_billing_period: billingPeriod,
        scheduled_change: null,
        created_at: now(),
        updated_at: now(),
        items: [{ price: structuredClone(t.items[0].price), quantity: 1, trial_dates: trial ? billingPeriod : null }],
      };
      fake.subscriptions.set(subId, subscription);
      fake.history.set(subId, [
        {
          id: id("subhis"),
          subscription_id: subId,
          occurred_at: now(),
          detail: {
            action: "subscription_created",
            current_billing_period: billingPeriod,
          },
        },
      ]);
      return subId;
    },
    adjustment(transactionId, action, amount, status = "approved") {
      const t = fake.transactions.get(transactionId)!;
      const adjId = id("adj");
      const adjustment = {
        id: adjId,
        transaction_id: transactionId,
        customer_id: t.customer_id,
        subscription_id: t.subscription_id,
        action,
        status,
        type: "partial",
        currency_code: t.currency_code,
        updated_at: now(),
        items: [
          {
            item_id: t.details.line_items[0].id,
            type: "partial",
            amount,
            totals: { subtotal: amount, tax: "0", total: amount },
          },
        ],
        totals: { subtotal: amount, tax: "0", total: amount },
      };
      const all = fake.adjustments.get(transactionId) ?? [];
      all.push(adjustment);
      fake.adjustments.set(transactionId, all);
      const sum = all
        .filter(
          (a) => a.status === "approved" && !a.action.endsWith("_reverse"),
        )
        .reduce((s, a) => s + BigInt(a.totals.subtotal), 0n);
      t.details.adjusted_totals.subtotal = (
        BigInt(t.details.line_items[0].totals.subtotal) - BigInt(t.details.line_items[0].totals.discount) - sum
      ).toString();
      t.details.adjusted_totals.total = (BigInt(t.details.adjusted_totals.subtotal) + BigInt(t.details.adjusted_totals.tax)).toString();
      t.updated_at = now();
      return adjId;
    },
    close: async () => {
      await new Promise<void>((resolve, reject) =>
        server.close((e) => (e ? reject(e) : resolve())),
      );
    },
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, fake.url);
    let body: Record<string, unknown> | undefined;
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    if (chunks.length) body = JSON.parse(Buffer.concat(chunks).toString());
    fake.requests.push({
      method: req.method!,
      path: url.pathname + url.search,
      body,
    });
    const faultIndex = fake.faults.findIndex((f) => f.path === url.pathname);
    const fault =
      faultIndex < 0 ? undefined : fake.faults.splice(faultIndex, 1)[0];
    if (fault?.kind === "error") {
      res.writeHead(fault.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(fault.body));
      return;
    }
    if (fault?.kind === "unavailable" || fault?.kind === "forbidden") {
      res.writeHead(fault.kind === "forbidden" ? 403 : 503);
      res.end("{}");
      return;
    }
    const answer = (data: unknown, status = 200) => {
      if (fault?.kind === "lose_response") {
        res.destroy();
        return;
      }
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(fault?.kind === "malformed_response" ? "{" : JSON.stringify({ data }));
    };
    const list = (values: Record<string, any>[]) => {
      const after = Number(url.searchParams.get("after") ?? 0);
      const page = values.slice(after, after + fake.pageSize);
      const more = after + page.length < values.length;
      url.searchParams.set("after", String(after + page.length));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: page,
          meta: {
            pagination: { has_more: more, next: url.href },
          },
        }),
      );
    };
    if (req.method === "GET" && url.pathname === `/products/${productId}`) {
      answer({ id: productId, status: "active" });
      return;
    }
    if (req.method === "GET" && url.pathname.startsWith("/prices/")) {
      answer(price(url.pathname.split("/")[2]!));
      return;
    }
    if (url.pathname === "/pricing-preview" && req.method === "POST") {
      const address = body?.address as {country_code: string; postal_code?: string} | undefined;
      const country = address?.country_code ?? fake.ipLocations.get(body?.customer_ip_address as string) ?? "US";
      const localized = fake.locations.get(country);
      if (!localized) { res.writeHead(400); res.end("{}"); return; }
      const currency = localized.currency;
      answer({currency_code: currency, address: {country_code: country, postal_code: address?.postal_code ?? null}, discount_id: null,
        details: {line_items: (body!.items as {price_id: string; quantity: number}[]).map(item => {
          const yearly = item.price_id === yearlyPriceId;
          const amount = yearly ? localized.yearly : localized.monthly;
          const tax = localized.tax ?? "0";
          return {price: price(item.price_id), quantity: item.quantity,
            totals: {subtotal: amount, tax, discount: "0", total: (BigInt(amount) + BigInt(tax)).toString()},
            formatted_totals: {subtotal: new Intl.NumberFormat("en-US", {style: "currency", currency}).format(Number(amount) / 10 ** new Intl.NumberFormat("en-US", {style: "currency", currency}).resolvedOptions().maximumFractionDigits!)},
          };
        }).reverse()},
      });
      return;
    }
    if (url.pathname === "/customers" && req.method === "POST") {
      if ([...fake.customers.values()].some((c) => c.email === body?.email)) {
        res.writeHead(409);
        res.end("{}");
        return;
      }
      const customer = {
        id: id("ctm"),
        email: body?.email,
        status: "active",
        custom_data: body?.custom_data ?? null,
        created_at: now(),
      };
      fake.customers.set(customer.id, customer);
      answer(customer, 201);
      return;
    }
    if (url.pathname === "/customers" && req.method === "GET") {
      list(
        [...fake.customers.values()].filter(
          (c) =>
            !url.searchParams.has("email") ||
            c.email === url.searchParams.get("email"),
        ),
      );
      return;
    }
    if (url.pathname.match(/^\/customers\/[^/]+\/portal-sessions$/)) {
      answer({
        urls: {
          general: {
            overview:
              "https://sandbox-customer-portal.paddle.com/capability-secret",
          },
          subscriptions: ((body?.subscription_ids ?? []) as string[]).map((subscriptionId) => ({
            id: subscriptionId,
            cancel_subscription: `https://sandbox-customer-portal.paddle.com/cancel-fixture?subscription_id=${subscriptionId}`,
          })),
        },
      });
      return;
    }
    if (url.pathname.startsWith("/customers/") && req.method === "GET") {
      answer(fake.customers.get(url.pathname.split("/")[2]!));
      return;
    }
    if (url.pathname === "/transactions" && req.method === "POST") {
      const items = body!.items as { price_id: string; quantity: number }[];
      const offer = price(items[0]!.price_id);
      const currency = body!.currency_code as string;
      const yearly = offer.id === yearlyPriceId;
      const localized = [...fake.locations.values()].find(location => location.currency === currency)!;
      const subtotal = offer.trial_period !== null ? "0" : yearly ? localized.yearly : localized.monthly;
      const tax = offer.trial_period !== null ? "0" : localized.tax ?? "0";
      const amount = (BigInt(subtotal) + BigInt(tax)).toString();
      const transaction = {
        id: id("txn"),
        customer_id: body!.customer_id,
        subscription_id: null,
        status: "draft",
        origin: "api",
        collection_mode: body!.collection_mode,
        currency_code: body!.currency_code,
        discount_id: null,
        billing_period: null,
        custom_data: body!.custom_data,
        created_at: now(),
        updated_at: now(),
        items: [
          { price: structuredClone(offer), quantity: items[0]!.quantity, proration: null },
        ],
        details: {
          totals: {
            total: amount,
            grand_total: amount,
            balance: amount,
            discount: "0",
            currency_code: currency,
          },
          adjusted_totals: {
            subtotal,
            tax,
            total: amount,
            currency_code: currency,
          },
          line_items: [
            {
              id: id("txnitm"),
              price_id: offer.id,
              quantity: 1,
              totals: {
                subtotal,
                discount: "0",
                tax,
                total: amount,
              },
            },
          ],
        },
        payments: [],
      };
      fake.transactions.set(transaction.id, transaction);
      answer(transaction, 201);
      return;
    }
    if (url.pathname === "/transactions" && req.method === "GET") {
      list(
        [...fake.transactions.values()].filter(
          (t) =>
            !url.searchParams.has("customer_id") ||
            t.customer_id === url.searchParams.get("customer_id"),
        ),
      );
      return;
    }
    if (url.pathname.startsWith("/transactions/") && req.method === "PATCH") {
      const t = fake.transactions.get(url.pathname.split("/")[2]!)!;
      if (!["draft", "ready", "billed"].includes(t.status) || t.origin !== "api") {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { type: "request_error", code: "transaction_invalid_status_change" } }));
        return;
      }
      t.status = "canceled";
      t.updated_at = now();
      answer(t);
      return;
    }
    if (url.pathname.match(/^\/transactions\/[^/]+\/invoice$/) && req.method === "GET") {
      const transactionId = url.pathname.split("/")[2]!;
      answer({url: `https://sandbox-api.paddle.com/invoices/${transactionId}.pdf?token=${id("pdf")}`});
      return;
    }
    if (url.pathname.startsWith("/transactions/") && req.method === "GET") {
      answer(fake.transactions.get(url.pathname.split("/")[2]!));
      return;
    }
    if (url.pathname === "/subscriptions" && req.method === "GET") {
      list(
        [...fake.subscriptions.values()].filter(
          (s) =>
            !url.searchParams.has("customer_id") ||
            s.customer_id === url.searchParams.get("customer_id"),
        ),
      );
      return;
    }
    if (url.pathname.match(/^\/subscriptions\/[^/]+\/history$/)) {
      list(fake.history.get(url.pathname.split("/")[2]!) ?? []);
      return;
    }
    if (url.pathname.match(/^\/subscriptions\/[^/]+\/cancel$/)) {
      const s = fake.subscriptions.get(url.pathname.split("/")[2]!)!;
      s.status = "canceled";
      s.updated_at = now();
      answer(s);
      return;
    }
    if (url.pathname.startsWith("/subscriptions/") && req.method === "GET") {
      answer(fake.subscriptions.get(url.pathname.split("/")[2]!));
      return;
    }
    if (url.pathname === "/adjustments") {
      list(fake.adjustments.get(url.searchParams.get("transaction_id")!) ?? []);
      return;
    }
    res.writeHead(404);
    res.end("{}");
  });
  fake.url = (await listenOnEphemeralPort(server, "fake Paddle")).url;
  return fake;
}
