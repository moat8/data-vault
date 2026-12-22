import "reflect-metadata";
import { fileURLToPath } from "node:url";
import type { INestApplicationContext } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module.js";
import { TOKEN_PROBE_DEADLINE_MS } from "./modules/connections/connect.service.js";
import { ConnectionLifecycleService } from "./modules/connections/connection-lifecycle.service.js";
import { ConnectionsRepository } from "./modules/connections/connections.repository.js";
import { CredentialStore } from "./modules/connections/credential-store.js";
import { TokenEndpointRefused } from "./modules/connections/oauth-token-endpoint.js";
import { ConnectionVaultUnscopedRepository } from "./modules/connections/unscoped/connection-vault.repository.js";
import { UnusableCredential, accessTokenOf, sealedOriginOf } from "./modules/ingestion/credential-authorizer.js";
import { CREDENTIAL_RENEWAL, CredentialProbeRefused, type CredentialRenewal } from "./modules/ingestion/credential-renewal.js";
import { SourceRegistry } from "./modules/ingestion/source-registry.js";
import { SourceRuntime } from "./modules/ingestion/source-runtime.js";
import { DatabaseService } from "./platform/db/database.module.js";
import { ConfigService } from "./platform/config/config.service.js";
import { mintVaultScopeForOperator } from "./platform/db/scope/vault-scope.operator.js";
import { RedactingConsoleLogger } from "./platform/http/log-redaction.js";

/**
 * A Connection in `needs_reconnect` may be broken wrongly [see the ticket's grilling]: the stored
 * refresh token can still be alive, or dead only because it finally hit an honest expiry that one
 * more renewal clears. This is the CLI that finds out and repairs the row when it can, on prod, by
 * hand:
 *
 *     docker exec <api container> node apps/api/dist/main.revive.js <connectionId>
 *
 * Same DI reason as `main.seed.ts` — `node dist/…`, not `tsx src/…`: Nest resolves constructor
 * parameters from `design:paramtypes`, which esbuild (and therefore `tsx`) does not emit. Run
 * `pnpm build` first.
 *
 * ## The one rule
 *
 * *Only from `needs_reconnect`.* Everything else this script does is the same probe the runtime
 * already trusts, reused rather than re-implemented [see `## Same probe code` below]:
 *
 * 1. The **stored** token is probed. Alive → `active`, nothing renewed. Dead is `CredentialProbeRefused`
 *    from the probe itself, **or** `UnusableCredential` from `accessTokenOf` before the probe ever
 *    runs — the shape a probe-refused renewal now persists on purpose: `{ accessToken: "", refreshToken:
 *    <rotated> }` [`credential-renewal.ts` rule 4], so the rotated refresh token a rotating provider
 *    already spent the old one for is not lost even though the read it came from ended. Both count as
 *    dead; neither is *could not tell*.
 * 2. Dead → `CredentialRenewal.renew` — the same POST → probe → persist `credential-renewal.ts` runs
 *    mid-read — and the freshly minted token is probed again inside it. That succeeds → `active`. The
 *    empty-access-token case above still passes `current: stored` unchanged: the renewal's own re-read
 *    compares stored and refused access tokens for equality (both `""`) and its `expires_at` is the
 *    epoch, so rule 3 (*not renewed again before it expires*) does not block it — it POSTs.
 * 3. `invalid_grant` from the token endpoint, or the renewed token refused by the probe too → the
 *    Connection **stays** `needs_reconnect`; the line printed says why, and only a person reconnecting
 *    fixes it.
 * 4. Anything else — an outage, a lock timeout, an `AuthKind` nobody wrote a renewal for — is *could
 *    not tell*: the Connection is left exactly where it was and the script exits non-zero, so the
 *    next attempt is a re-run rather than a guess.
 *
 * There is no fifth branch and no source-type name anywhere in this file — the outcome is read off
 * the renewal system's own closed vocabulary of errors, the same one `source-runtime.ts` reads.
 *
 * ⚠ **Known, by design: a Connection broken by `invalid_grant` whose access token is still alive
 * passes step 1.** The refresh token is what `invalid_grant` says is gone; the access token minted
 * from it can outlive that by up to an hour and still answer the stored-token probe. This script
 * marks such a Connection `active` on that probe alone — correctly, by the same rule
 * `credential-renewal.ts` itself applies (a token that still passes the probe is not renewed again
 * before its `expires_at`) — and it breaks again at its next renewal, the moment that access token
 * expires and there is no refresh token left to mint another. Re-running this script then meets
 * `invalid_grant` for real. Not a bug to fix here: distinguishing the two would mean calling the
 * token endpoint on every revive even when the stored access token is fine, which is a POST this
 * script has no reason to make.
 *
 * ## Same probe code, no second copy
 *
 * `SourceRuntime.probeAccessToken` is the **only** implementation of a probe in this codebase; this
 * script calls it directly on the stored token and hands it to `CredentialRenewal.renew` as the
 * `probe` a mid-read renewal would supply. Nothing here re-derives what "alive" means.
 *
 * ## What "probe the stored token" cannot mean for every Source
 *
 * `SourcePlugin.providerAccount` is not required to make a network call — Fathom's reads the
 * `user_id` off a token *response* it does not have here and makes none [`sources/fathom/fathom.ts`].
 * Handed no stored `tokenFields` (this script has none to hand — the original token response is
 * long gone), Fathom's `providerAccount` throws `FathomAccountUnidentifiable`, which its classifier
 * does not recognise as `credentialStale`, so `probeAccessToken` rethrows it as-is: this script's
 * generic *could not tell* branch, exit non-zero, one honest line. There is no `SourcePlugin` field
 * that declares *"a probe here proves nothing"*, so nothing here branches on Fathom's name to skip
 * the call — the wrong answer for a provider that ever adds one falls out on its own the same way.
 *
 * ## The scope this needed a fifth door for
 *
 * An operator has a Connection id and nothing else — no principal, no Vault. `vault-scope.operator.ts`
 * (door 5) and `connections/unscoped/connection-vault.repository.ts` are the smallest pair that
 * resolves one to the other without widening what any *other* caller in this codebase may do; see
 * their own headers for the argument.
 *
 * ## `openAttachable` already accepted `needs_reconnect`
 *
 * The renewal's re-read (`credential-authorizer.ts`'s `readSecretDocument` aside, the actual read is
 * `CredentialStore.openAttachable` → `CredentialsRepository.findAttachable`) predicates on
 * `state in ('connecting', 'active', 'needs_reconnect')` already — no change was needed in
 * `credential-renewal.ts` or `credentials.repository.ts` for this script to call `renew()` against a
 * `needs_reconnect` row.
 *
 * ## The state flip
 *
 * `needs_reconnect → active` goes through the lifecycle's Account-first repair boundary and
 * `ConnectionsRepository.updateState`. It is called
 * with no `changes`: this script never re-authorizes (no new `connectedAt` episode, no fresh
 * `notices`, no renamed account — `reconnect`'s three extra writes are for a *new* grant landing, and
 * a revive attaches no new grant when the stored token was already alive, and reuses the *same*
 * grant's refresh token when it renews). Read history (`last_read_outcome`, `last_read_failed_at`) is
 * untouched on purpose — `recordReadLanded` already clears the former on the next successful read,
 * and the latter is deliberately never erased by anything in this codebase [`connections.repository.ts`].
 */

export interface ReviveOutcome {
  readonly connectionId: string;
  /** `true` only when the Connection is `active` by the time this returns. */
  readonly revived: boolean;
  /** One line, plain — what `main` prints. */
  readonly message: string;
}

/**
 * The business logic, decoupled from the CLI's own boot so a test can drive it against a running
 * app's own DI container — the same split `main.seed.ts` makes between `seedFixtureConnection` and
 * `main`.
 */
export async function reviveConnection(app: INestApplicationContext, connectionId: string): Promise<ReviveOutcome> {
  const db = app.get(DatabaseService).db;

  const vaultId = await new ConnectionVaultUnscopedRepository(db).findVaultId(connectionId);
  if (vaultId === undefined) {
    return { connectionId, revived: false, message: `revive: no connection ${connectionId}` };
  }
  const scope = mintVaultScopeForOperator({ connectionId, vaultId });

  const repository = new ConnectionsRepository(db);
  const connection = await repository.findById(scope, connectionId);
  if (!connection) {
    return { connectionId, revived: false, message: `revive: no connection ${connectionId}` };
  }
  if (app.get(ConfigService).config.billingEnforcementEnabled && connection.tariffPaused) return {connectionId, revived: false, message: `revive: connection ${connectionId} is paused by its plan — nothing to do`};
  if (connection.state !== "needs_reconnect") {
    return {
      connectionId,
      revived: false,
      message: `revive: connection ${connectionId} is ${connection.state}, not needs_reconnect — nothing to do`,
    };
  }

  const runtime = app.get(SourceRuntime);
  const credentials = app.get(CredentialStore);
  const registry = app.get(SourceRegistry);
  const renewal = app.get<CredentialRenewal>(CREDENTIAL_RENEWAL);

  const stored = await credentials.open(scope, connectionId);
  if (!stored) {
    return {
      connectionId,
      revived: false,
      message: `revive: connection ${connectionId} has no credential attached — reconnect from the dashboard instead`,
    };
  }

  // An operator runs this by hand and holds no lock, so the probe waits for budget as the dashboard's repair
  // does — a Source whose probe is two requests (IBKR's Flex) could not tell otherwise [ibkr acceptance item 3].
  const probe = (accessToken: string, tokenFields?: Parameters<SourceRuntime["probeAccessToken"]>[3]) =>
    runtime.probeAccessToken(scope, connection, accessToken, tokenFields, sealedOriginOf(stored), {
      deadlineMs: TOKEN_PROBE_DEADLINE_MS,
      waitForBudget: true,
    });

  let dead = false;
  try {
    await probe(accessTokenOf(stored));
  } catch (probeError) {
    // `UnusableCredential` here means `accessTokenOf` found no access token to probe at all — the
    // shape a probe-refused renewal now persists on purpose (`credential-renewal.ts` rule 4:
    // `{ accessToken: "", refreshToken: <rotated> }`, `expiresAt` the epoch, so the rotated refresh
    // token is not lost even though the read it came from ended). That is a *known*-dead token, not
    // an unreadable one — treated exactly like `CredentialProbeRefused` below, straight to renewing.
    if (!(probeError instanceof CredentialProbeRefused) && !(probeError instanceof UnusableCredential)) {
      return {
        connectionId,
        revived: false,
        message: `revive: connection ${connectionId} — could not tell whether the stored token works: ${describeError(probeError)}`,
      };
    }
    dead = true;
  }

  if (!dead) {
    // ponytail: a state-machine race here (another writer moved the row between the read above and
    // this write) surfaces as an uncaught error out of `markActive`, reported by `main`'s own catch
    // rather than folded into one of this function's four messages — rare enough, for an operator
    // running one id by hand, that a distinct fifth message would be a branch nobody reads.
    await app.get(ConnectionLifecycleService).revive(scope, connectionId, connection.connectedAt);
    return { connectionId, revived: true, message: `revive: connection ${connectionId} — the stored token still works; marked active` };
  }

  const plugin = registry.require(connection.sourceType);
  try {
    await renewal.renew({
      scope,
      connectionId,
      episode: connection.connectedAt,
      authKind: plugin.authKind,
      current: stored,
      probe,
    });
  } catch (renewError) {
    if (renewError instanceof TokenEndpointRefused && renewError.isInvalidGrant) {
      return {
        connectionId,
        revived: false,
        message: `revive: connection ${connectionId} stays needs_reconnect — invalid_grant: only the person can reconnect`,
      };
    }
    if (renewError instanceof CredentialProbeRefused) {
      return {
        connectionId,
        revived: false,
        message: `revive: connection ${connectionId} stays needs_reconnect — the renewed token was refused too: ${renewError.message}`,
      };
    }
    return {
      connectionId,
      revived: false,
      message: `revive: connection ${connectionId} — could not tell whether renewing would help: ${describeError(renewError)}`,
    };
  }

  await app.get(ConnectionLifecycleService).revive(scope, connectionId, connection.connectedAt);
  return { connectionId, revived: true, message: `revive: connection ${connectionId} — the stored token was dead; renewed it and marked active` };
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const connectionId = argv[0];
  if (!connectionId) {
    throw new Error("revive: usage: node dist/main.revive.js <connectionId>");
  }

  const app = await NestFactory.createApplicationContext(AppModule, {
    // Same logger every other entrypoint installs [`main.api.ts`, `main.admin.ts`, `main.worker.ts`,
    // `main.cron.ts`] — a plain `ConsoleLogger` would print whatever a thrown error or a stack trace
    // quotes verbatim, and a renewal's own errors can quote a token endpoint's body
    // [`credential-renewal.ts`'s masking of its own error log is not this process's].
    logger: new RedactingConsoleLogger({ logLevels: ["error", "warn"] }),
  });
  try {
    const outcome = await reviveConnection(app, connectionId);
    console.log(outcome.message);
    if (!outcome.revived) process.exitCode = 1;
  } finally {
    await app.close();
  }
}

// Guarded so a test can import `reviveConnection`/`main` without running a CLI; the same shape as
// the other entrypoints.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
