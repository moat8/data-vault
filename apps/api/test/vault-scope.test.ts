import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { newUuidV7 } from "../src/platform/db/uuid.js";
import {
  isVaultScope,
  mintVaultScopeForResolvedPrincipal,
  requireVaultScope,
  ScopeResolutionError,
} from "../src/platform/db/scope/vault-scope.js";
import { vaultScopeForTest } from "../src/platform/db/scope/vault-scope.testing.js";

/**
 * The runtime half of *"forgot to filter by tenant" must not be expressible*. The type half is
 * `src/platform/db/scope/scope-type-invariants.ts`, checked by `tsc`; this file covers what types
 * cannot: fail-closed behaviour at the boundary, and **who is allowed to mint a scope at all**.
 */

const SRC_ROOT = fileURLToPath(new URL("../src", import.meta.url));

function sourceFiles(): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts")) found.push(full);
    }
  };
  walk(SRC_ROOT);
  return found;
}

/**
 * Module specifiers a file actually imports. Parsed rather than grepped, so a doc comment that
 * *names* a forbidden import (this mechanism's files talk about each other constantly) is not
 * mistaken for one.
 */
function importSpecifiersOf(file: string): string[] {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.ES2022, true);
  const specifiers: string[] = [];
  for (const statement of source.statements) {
    const moduleSpecifier =
      ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement) ? statement.moduleSpecifier : undefined;
    if (moduleSpecifier && ts.isStringLiteral(moduleSpecifier)) specifiers.push(moduleSpecifier.text);
  }
  return specifiers;
}

function filesImporting(specifier: string): string[] {
  return sourceFiles()
    .filter((file) => importSpecifiersOf(file).some((imported) => imported.endsWith(specifier)))
    .map((file) => relative(SRC_ROOT, file).replaceAll("\\", "/"))
    .sort();
}

describe("minting a VaultScope", () => {
  it("produces a scope from a principal the guard resolved", () => {
    const vaultId = newUuidV7();

    const scope = mintVaultScopeForResolvedPrincipal({ kind: "session", vaultId });

    expect(scope.vaultId).toBe(vaultId);
    expect(isVaultScope(scope)).toBe(true);
    expect(String(scope)).toBe(`VaultScope(${vaultId})`);
  });

  it("refuses a principal whose vault id is not one — deny, never a scope over undefined", () => {
    expect(() => mintVaultScopeForResolvedPrincipal({ kind: "device-token", vaultId: "" })).toThrow(
      ScopeResolutionError,
    );
    expect(() => mintVaultScopeForResolvedPrincipal({ kind: "session", vaultId: "vault-1" })).toThrow(
      ScopeResolutionError,
    );
    expect(() =>
      mintVaultScopeForResolvedPrincipal({ kind: "session", vaultId: undefined as unknown as string }),
    ).toThrow(ScopeResolutionError);
  });

  it("mints for each principal kind, including the owned push-registration recovery row", () => {
    // The fifth: Telegram's webhook, whose push-endpoint row — matched by
    // the SHA-256 of the secret header — is the credential and names its Vault.  The sixth: the help assistant's signed ten-minute grant.
    const kinds = ["session", "device-token", "setup-code", "oauth-state", "webhook-secret", "assistant-grant", "push-registration"] as const;
    for (const kind of kinds) {
      const vaultId = newUuidV7();
      expect(mintVaultScopeForResolvedPrincipal({ kind, vaultId }).vaultId, kind).toBe(vaultId);
    }
  });

  it("refuses a principal that never named how it was authenticated", () => {
    expect(() =>
      mintVaultScopeForResolvedPrincipal({ kind: "guessed" as never, vaultId: newUuidV7() }),
    ).toThrow(ScopeResolutionError);
  });

  it("is immutable once minted, so a later line cannot retarget it", () => {
    const scope = vaultScopeForTest();

    expect(() => {
      (scope as { vaultId: string }).vaultId = newUuidV7();
    }).toThrow(TypeError);
  });
});

describe("requireVaultScope — the runtime boundary", () => {
  it("passes a real scope through", () => {
    const scope = vaultScopeForTest();

    expect(requireVaultScope(scope)).toBe(scope);
  });

  it("refuses anything shaped like one", () => {
    // The exact value a determined `as unknown as VaultScope` produces. The type system cannot
    // stop that cast; this is what stops the query it would have built.
    expect(() => requireVaultScope({ vaultId: newUuidV7() })).toThrow(ScopeResolutionError);
    expect(() => requireVaultScope(newUuidV7())).toThrow(ScopeResolutionError);
    expect(() => requireVaultScope(undefined)).toThrow(ScopeResolutionError);
    expect(() => requireVaultScope(null)).toThrow(ScopeResolutionError);
  });
});

/**
 * The claim these tests hold is the whole mechanism's premise: **the doors are countable, named,
 * and one of them is not open to production code.** Nothing else in `src/` may construct a scope,
 * so "which code paths can invent a tenant?" stays answerable by reading three functions instead of
 * auditing a codebase.
 *
 *  The third — `vault-scope.background.ts` — carries a Vault that
 * door 1 *already resolved* across a queue, which an HTTP-shaped scope cannot do by itself: the
 * request that enqueued the job is gone by the time the worker runs it. Read that file before
 * judging it; it argues its own narrowness, and the argument is that there is no shape of argument
 * meaning *every* Vault.
 *
 * The fourth — `vault-scope.seed.ts` — arrived with the dashboard's development seed. It is the narrowest of the four and its narrowness is entirely this list: exactly
 * one file under `src/` may import it, and that file refuses to run outside development.
 *
 * The fifth — `vault-scope.operator.ts` — is `main.revive.ts`'s. Unlike the seed door it runs in production, because the Connection it repairs is a production
 * fact; what proves the tenant is the Connection id an operator already has, resolved to a Vault by
 * one unscoped lookup before this mints anything (`connections/unscoped/connection-vault.repository.ts`).
 *
 * **The number is not the invariant — the list is.** A sixth door is not forbidden; it is required
 * to be deliberate, and this assertion is what makes adding one an act rather than an accident.
 */
describe("the doors", () => {
  it("lets only the five named doors reach the constructor", () => {
    expect(filesImporting("vault-scope.internal.js")).toEqual([
      "platform/db/scope/vault-scope.background.ts",
      "platform/db/scope/vault-scope.operator.ts",
      "platform/db/scope/vault-scope.seed.ts",
      "platform/db/scope/vault-scope.testing.ts",
      "platform/db/scope/vault-scope.ts",
    ]);
  });

  it("keeps the test door out of src/ entirely", () => {
    expect(filesImporting("vault-scope.testing.js")).toEqual([]);
  });

  /**
   * The seed door's whole safety argument. It mints a scope with nobody authenticated, which is
   * acceptable for exactly one named development convenience and for nothing else — so the day a
   * second file reaches for it, this goes red and somebody has to justify a general-purpose way of
   * acquiring a tenant instead of quietly acquiring one.
   */
  it("lets exactly one file — the seed entrypoint — through the seed door", () => {
    expect(filesImporting("vault-scope.seed.js")).toEqual(["main.seed.ts"]);
  });

  /**
   * The operator door's whole safety argument, the same shape as the seed door's: it mints a scope
   * from a Connection id and nothing else, which is acceptable for exactly one named operator
   * convenience  and for nothing else.
   */
  it("limits the operator door to the declared operator entrypoints", () => {
    expect(filesImporting("vault-scope.operator.js")).toEqual(["main.revive.ts", "main.slack-archive-adopt.ts", "modules/billing/billing-operator.service.ts"].sort());
  });
});
