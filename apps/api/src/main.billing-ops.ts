import "reflect-metadata";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { randomUUID } from "node:crypto";
import { hostname, userInfo } from "node:os";
import { NestFactory } from "@nestjs/core";
import { z } from "zod";
import { BillingOperatorModule } from "./billing-operator.module.js";
import { BillingOperatorService, type BillingOperatorOutcome } from "./modules/billing/billing-operator.service.js";
import { AccountsRepository } from "./modules/identity/unscoped/accounts.repository.js";
import { DatabaseService } from "./platform/db/database.module.js";
import { ConfigService } from "./platform/config/config.service.js";
import { RedactingConsoleLogger } from "./platform/http/log-redaction.js";

export function parseBillingOperatorArgs(argv: readonly string[]) {
  const { values, positionals, tokens } = parseArgs({
    args: [...argv],
    strict: true,
    allowPositionals: true,
    tokens: true,
    options: {
      account: { type: "string" },
      email: { type: "string" },
      operation: { type: "string" },
      actor: { type: "string" },
      reason: { type: "string" },
      until: { type: "string" },
      duration: { type: "string" },
      indefinite: { type: "boolean" },
      grant: { type: "string" },
      subscription: { type: "string" },
      attempt: { type: "string" },
      transaction: { type: "string" },
      customer: { type: "string" },
      absent: { type: "boolean" },
      evidence: { type: "string" },
    },
  });
  const seen = new Set<string>();
  for (const token of tokens)
    if (token.kind === "option") {
      if (seen.has(token.name)) throw new Error("Duplicate operator flag");
      seen.add(token.name);
    }
  if (positionals.length !== 1)
    throw new Error("Select exactly one billing operation");
  if ((values.account !== undefined) === (values.email !== undefined))
    throw new Error("Select exactly one Account UUID or email");
  if ([values.until !== undefined, values.duration !== undefined, values.indefinite === true].filter(Boolean).length > 1)
    throw new Error("Select only one of until, duration or indefinite");
  let until = values.until;
  if (values.duration !== undefined) {
    if (!["grant", "extend", "past-due-to-manual"].includes(positionals[0]!))
      throw new Error("Duration does not match the selected operation");
    const match = /^([1-9]\d*)(mo|m|h|d|w)$/.exec(values.duration);
    if (!match || !Number.isSafeInteger(Number(match[1])))
      throw new Error("Duration requires a positive integer and m, h, d, w or mo");
    const amount = Number(match[1]);
    const deadline = new Date();
    if (match[2] === "mo") {
      const day = deadline.getUTCDate();
      deadline.setUTCDate(1);
      // Find month end first so January 31 does not overflow into March.
      deadline.setUTCMonth(deadline.getUTCMonth() + amount + 1, 0);
      deadline.setUTCDate(Math.min(day, deadline.getUTCDate()));
    } else {
      const milliseconds: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };
      deadline.setTime(deadline.getTime() + amount * milliseconds[match[2]!]!);
    }
    until = z.iso.datetime({ offset: false }).parse(deadline.toISOString());
  }
  return {
    action: positionals[0],
    accountId: values.account,
    ...(values.email !== undefined ? { email: z.email().parse(values.email.trim()) } : {}),
    operationId: values.operation ?? randomUUID(),
    actor: values.actor ?? `${userInfo().username}@${hostname()}`,
    reason: values.reason,
    ...(until ? { until } : {}),
    ...(values.indefinite ? { indefinite: true } : {}),
    ...(values.grant ? { grantId: values.grant } : {}),
    ...(values.subscription ? { subscriptionId: values.subscription } : {}),
    ...(values.attempt ? { attemptId: values.attempt } : {}),
    ...(values.transaction ? { transactionId: values.transaction } : {}),
    ...(values.customer ? { customerId: values.customer } : {}),
    ...(values.absent ? { absent: true } : {}),
    ...(values.evidence ? { evidence: values.evidence } : {}),
  };
}
export async function main(
  argv: readonly string[] = process.argv.slice(2),
): Promise<void> {
  if (argv.length === 1 && argv[0] === "--help") {
    console.log(`billing-ops ACTION (--account UUID | --email EMAIL) --reason REASON [--operation UUID] [--actor IDENTITY]
Defaults: a new operation UUID and the current OS user@hostname as actor. Both are printed to stderr before execution.
Finite term: --until UTC_TIMESTAMP or --duration 30m|12h|7d|2w|3mo, measured from command start. Months clamp to the target month's last day.
Actions: grant, extend, indefinite, revoke, past-due-to-manual, reconcile, resolve-checkout, resolve-customer, delete-account.
past-due-to-manual --subscription COMMON_SUBSCRIPTION_UUID (--until UTC_TIMESTAMP | --duration DURATION | --indefinite) [--evidence REFERENCE]
Explicit trusted transition only: refuses paid/paused or uncertain obligations; verifies immediate cancellation and fresh financial facts before manual issuance.
Retry with the original operation UUID, actor, Account UUID and printed --until instead of --duration; never repeat cancellation manually.`);
    return;
  }
  let request: ReturnType<typeof parseBillingOperatorArgs>;
  try {
    request = parseBillingOperatorArgs(argv);
  } catch {
    console.error(
      "billing-ops: invalid command or flags; run with --help",
    );
    process.exitCode = 2;
    return;
  }
  console.error(`billing-ops: ${JSON.stringify({ operation_id: request.operationId, actor: request.actor, until: request.until })}`);
  const app = await NestFactory.createApplicationContext(BillingOperatorModule, {
    logger: new RedactingConsoleLogger({ logLevels: ["error", "warn"] }),
  });
  try {
    const config = app.get(ConfigService).config;
    const { email, ...args } = request;
    const accountId = args.accountId ?? (config.billingEnabled
      ? (await new AccountsRepository(app.get(DatabaseService).db).findByEmail(email!))?.id
      : undefined);
    if (accountId) console.error(`billing-ops: ${JSON.stringify({ account_id: accountId })}`);
    const outcome: BillingOperatorOutcome = config.billingEnabled && email !== undefined && !accountId
      ? { exitCode: 2, result: { state: "invalid", message: "Account email not found" } }
      : await app.get(BillingOperatorService).execute({ ...args, accountId });
    console.log(
      JSON.stringify({
        environment: config.billing.environment ?? "off",
        account_id: accountId,
        operation_id: request.operationId,
        actor: request.actor,
        ...(request.until ? { until: request.until } : {}),
        ...outcome.result,
      }),
    );
    process.exitCode = outcome.exitCode;
  } finally {
    await app.close();
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url))
  main().catch(() => {
    console.error(
      "billing-ops: unexpected failure; inspect restricted service logs",
    );
    process.exitCode = 1;
  });
