import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * **The lock and the episode, pinned by reading the source**.
 *
 * A disconnect and a landing read are two transactions that write the same Connection's Manifest
 * slice. What makes their bad interleavings *unreachable* rather than *unlikely* is a shape:
 *
 * 1. `disconnect` is **one** Account-first transaction, then takes the Connection's row lock.
 * 2. `reconcile`'s transaction opens with the same lock, carrying the episode predicate.
 * 3. Both locking reads say `for update`, and a credential attachment takes the same lock before it
 *    writes.
 *
 * `test/integration/connection-lifecycle.test.ts` proves the *behaviour* — both orders of the race,
 * and a real second connection blocking on the lock. It cannot prove the **shape**: a second
 * `db.transaction(` appearing inside `disconnect` would re-open the window between the purge and the
 * state write and every one of those tests would stay green, because the window is only visible to a
 * concurrent reader that arrives inside it. This file is that half, in the idiom this repository
 * already uses for its structural rules (`test/scope-first-parameter.test.ts`,
 * `test/no-state-changing-get.test.ts`): read the code, assert the shape, name what it would cost.
 *
 * It is deliberately not a lint over the whole tree. These are four methods with an argument
 * attached to each, and a rule broad enough to cover "every transaction" would be a rule nobody
 * could satisfy or read.
 */

const SRC_ROOT = fileURLToPath(new URL("../src", import.meta.url));

/** The source text of one method of one class, or a failure that names what it looked for. */
function methodText(relativeFile: string, className: string, methodName: string): string {
  const file = `${SRC_ROOT}/${relativeFile}`;
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.ES2022, true);
  for (const statement of source.statements) {
    if (!ts.isClassDeclaration(statement) || statement.name?.text !== className) continue;
    for (const member of statement.members) {
      if (!ts.isMethodDeclaration(member)) continue;
      const name = ts.isIdentifier(member.name) || ts.isPrivateIdentifier(member.name) ? member.name.text : undefined;
      if (name !== methodName) continue;
      return member.body?.getText() ?? "";
    }
  }
  throw new Error(`no ${className}.${methodName} in ${relativeFile} — the rule below has lost its subject`);
}

describe("a disconnect and a landing read are serialised on one row", () => {
  it("takes the row lock as the first statement of both transactions, with `for update`", () => {
    // ⚠ Under READ COMMITTED a plain `select` inside the reconcile's transaction does not stop the
    // disconnect committing underneath it, and a predicate carried on each write statement does not
    // either — the disconnect can commit after the reconcile's last statement and before its
    // `commit`. Only mutual exclusion on one row makes the interleaving unreachable.
    const repository = readFileSync(`${SRC_ROOT}/modules/connections/connections.repository.ts`, "utf8");
    for (const method of ["lockById", "lockIfLive"]) {
      expect(methodText("modules/connections/connections.repository.ts", "ConnectionsRepository", method)).toContain(
        'for("update")',
      );
    }
    // And they are the only two locking reads here, so "the lock" is a phrase with one meaning.
    expect(repository.match(/for\("update"\)/g)).toHaveLength(2);
  });

  it("keeps the episode predicate and the state predicate in the locking statement itself", () => {
    // One statement, so Postgres locks the row and *then* re-checks the qualification against the
    // version it locked: a read arriving mid-disconnect waits, sees the committed `disconnected`
    // row, and matches nothing. A check in a second statement would be read-then-act again.
    const lock = methodText("modules/connections/connections.repository.ts", "ConnectionsRepository", "lockIfLive");

    expect(lock).toContain('inArray(connections.state, ["active", "needs_reconnect"]');
    expect(lock).toContain("eq(connections.connectedAt, episode)");
  });

  it("commits the disconnect's writes in one Account-first transaction before any purge", () => {
    // ⚠ It was four writes in three transactions plus a statement, and the window between the purge
    // and the state write is the one that defeats every state-based check anybody could write: the
    // Manifest is already empty and the row still says `active`. A second `transaction(` here would
    // put that window back, silently.
    const disconnect = methodText(
      "modules/connections/connection-lifecycle.service.ts",
      "ConnectionLifecycleService",
      "disconnect",
    );

    const boundary = methodText("modules/connections/connection-lifecycle.service.ts", "ConnectionLifecycleService", "#withAccountLock");
    expect(boundary.match(/\.transaction\(/g)).toHaveLength(1);
    expect(boundary.indexOf("acquireBillingAccountLock")).toBeLessThan(boundary.indexOf("return work("));
    expect(disconnect.match(/this\.#withAccountLock\(/g)).toHaveLength(1);
    expect(disconnect).not.toContain(".transaction(");
    expect(disconnect.indexOf("settlePlanTransition")).toBeLessThan(disconnect.indexOf("lockById"));
    expect(disconnect.indexOf("lockById")).toBeLessThan(disconnect.indexOf("purgeConnection"));
    // The purge and the credential delete join *this* transaction rather than opening their own.
    expect(disconnect).toContain("purgeConnection(scope, connectionId, tx)");
    expect(disconnect).toContain("detach(scope, connectionId, tx)");
    expect(disconnect).toContain("forgetReadPosition");
    expect(disconnect).toContain('"disconnected"');
  });

  it("opens the reconcile's transaction with the guard, before any repository that writes", () => {
    // `#reconcile` holds the body both `reconcile` and `reconcilePortion` call:
    // every portion opens its own transaction with the same guard.
    const reconcile = methodText("modules/vault/reconciliation.service.ts", "ReconciliationService", "#reconcile");

    const lock = reconcile.indexOf("lockIfLive");
    expect(lock).toBeGreaterThan(-1);
    // The constructors rather than the class names, because the names also appear in the prose above
    // them and a rule that a comment can satisfy is not a rule.
    for (const writer of [
      "new ManifestFilesRepository(tx)",
      "new ManifestVersionRepository(tx)",
      "new ConnectionsRepository(tx).recordReadPosition",
    ]) {
      expect(reconcile.indexOf(writer)).toBeGreaterThan(lock);
    }
    // And the refusal it produces is the named one, not an exception: a person pressing *Disconnect*
    // is not a broken Source.
    expect(reconcile).toContain('refusal: "connection-is-no-longer-live"');
  });

  it("makes a credential attachment take the same lock, so a renewal cannot land after a purge", () => {
    // `attach` is an `insert … on conflict do update`, so with the row
    // deleted there is no conflict and the insert succeeds — a `disconnected` Connection holding a
    // live refresh token that nothing will ever delete. The predicate refuses it; the lock is what
    // stops the refusal being read-then-act against a disconnect that has not committed yet.
    const attach = methodText("modules/connections/credentials.repository.ts", "CredentialsRepository", "attach");
    // The predicate is written once and shared with the renewal's re-read, so the two cannot disagree about which attachment is live.
    const attachable = methodText("modules/connections/credentials.repository.ts", "CredentialsRepository", "#attachable");

    expect(attach).toContain("this.#attachable(scope, connectionId, input.episode)");
    expect(attachable).toContain('inArray(connections.state, ["connecting", "active", "needs_reconnect"]');
    expect(attach).toContain('for("update")');
    // ⚠ …and the episode beside the state, because the state list admits an `active` row that was
    // disconnected and reconnected while a read was in flight.
    expect(attachable).toContain("eq(connections.connectedAt, episode)");
  });

  it("⚠⚠ gives that attachment a transaction to hold the lock in, rather than the pool", () => {
    // *a lock taken
    // in autocommit is released by the next statement* [`lockById`'s own docblock]. `attach` is two
    // statements; `CredentialStore.attach` defaulted its executor to `this.#database.db`, the pool,
    // so the one caller the escalation was written about — the mid-read renewal, which passes no
    // executor — held the lock for the length of its `select` and no longer.
    //
    // `test/integration/connection-lifecycle.test.ts` drives the interleaving this shape forbids.
    // It cannot see the shape itself: a later refactor that returned the default to the pool would
    // reopen the window and every behavioural test that does not race would stay green.
    const attach = methodText("modules/connections/credential-store.ts", "CredentialStore", "attach");

    expect(attach).toContain("this.#database.db.transaction(");
    // And the seal is taken outside it — a KMS round trip inside a transaction holding a
    // Connection's row lock is a disconnect waiting on somebody else's provider.
    expect(attach.indexOf("encrypt")).toBeLessThan(attach.indexOf("transaction("));
  });

  it("carries the episode from the read that renews, so the caller cannot forget it", () => {
    // `SourceRuntime` is the only production caller of `renew`, and `connections.connected_at` off
    // the row its read started from is the only value that can answer *which attachment is this*.
    // A required field rather than an optional one, for the reason `reconcile`'s third parameter is
    // required: a guard a caller may omit is a guard a caller will omit.
    //
    // ⚠ **There are now two shapes of renewal caller, and both are counted**.
    // The ladder still renews inline (`this.#renewal.renew({`), and a session additionally builds a
    // `CredentialVendoredAuthority` — the thing a `401` *inside* a vendored Source reaches, which
    // renews on its own schedule and therefore has to be handed the same episode at construction.
    // Counting only the inline form would have let the second shape ship without the guard.
    const runtime = readFileSync(`${SRC_ROOT}/modules/ingestion/source-runtime.ts`, "utf8");
    const renewal = readFileSync(`${SRC_ROOT}/modules/ingestion/credential-renewal.ts`, "utf8");
    const authority = readFileSync(`${SRC_ROOT}/modules/ingestion/vendored/vendored-authority.ts`, "utf8");

    const renewalCallers =
      (runtime.match(/this\.#renewal\.renew\(\{/g)?.length ?? 0) +
      (runtime.match(/new CredentialVendoredAuthority\(\{/g)?.length ?? 0);
    expect(renewalCallers).toBeGreaterThan(0);
    expect(runtime.match(/episode: connection\.connectedAt,/g)).toHaveLength(renewalCallers);

    // And the authority spends what it was handed rather than inventing one, which is the half a
    // count in another file cannot see.
    expect(authority).toContain("readonly episode: Date | null;");
    expect(authority).toContain("episode,");
    expect(renewal).toContain("readonly episode: Date | null;");
  });
});
