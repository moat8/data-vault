import { readdirSync } from "node:fs";
import "reflect-metadata";
import { SourceOperationsController } from "../src/modules/platform/source-operations.controller.js";
import { PLATFORM_SCOPE_METADATA } from "../src/platform/http/principal.js";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * **No GET ever changes state**.
 *
 * A link carries no headers. `SameSite=Lax` attaches the session cookie to a top-level GET
 * navigation on purpose, so neither the double-submit token nor the `Origin` policy can rescue a
 * state-changing GET: by the time the request arrives it looks exactly like the user clicking a
 * link, because that is what it was. The only defence is that there is nothing to trigger.
 *
 * **This is asserted by reading the code, not by trusting a label.** A per-route "writes: false"
 * flag is self-certification; what follows walks the call graph from every `@Get` handler in
 * `src/` and fails if any of them can reach a database write — through a service, through a
 * repository, through a transaction callback, at any depth.
 * The one operational exception is Paddle's deployment-wide `billing_request_budget` counter:
 * opening an invoice or portal capability spends provider quota without changing Account data.
 *
 * ## Two things it does not prove, stated rather than implied
 *
 * - **A write behind an interface or an abstract method is invisible**, because there is no body
 *   to walk. Nothing on this layer routes a write that way; if something ever does, this test will
 *   go quiet rather than red, which is why the positive control below exists.
 * - **"State" here means a business row.** A handler that writes a file, enqueues a job or calls a third
 *   party is not caught. The provider request counter is excluded; dedicated billing integration
 *   tests verify navigation creates only an ephemeral capability, without mutating the customer.
 *
 * ## The two exceptions, and why neither is a hole
 *
 * **Both are OAuth callbacks, and both are GETs by construction**: a callback *is* a cross-site
 * top-level navigation and cannot be a POST. And these are
 * where the absolute statement meets the protocol it was written for.
 *
 * 1. `GET /api/auth/google/callback` — sign-in. Creates an Account, a Vault and a session row.
 *    Authorised by a single-use `state` sealed into a browser cookie, plus a PKCE verifier.
 * 2. `GET /api/oauth/callback` — the one Source callback, for every Source. Burns an `oauth_states` row, attaches a
 *    credential and moves a Connection to `active`. Authorised by a **server-side** single-use
 *    record we burn with one conditional write, which is a stronger credential than the first's.
 *
 * And *this file* had already settled it in
 * code. the assertion below makes a **cookie-authenticated writing GET inexpressible**, so a
 * session-guarded `/api/oauth/callback` was never a thing this codebase could say. The deciding argument
 * is the one that makes the assertion right in the first place: `SameSite=Lax` attaches the session
 * cookie to a top-level GET navigation by design, so a session on such a callback would add **no
 * CSRF protection whatsoever** — it would be a second copy of a fact the `state` record already
 * holds, and one that can go missing in a private window.
 *
 * The exception stays confined by the same assertion: a handler may be on this list **only if it is
 * `@Public()`**. A cookie-authenticated GET that writes stays impossible, and the list itself is
 * asserted by name below so a third arrives as an edit rather than as a side effect.
 */

// These explicit OAuth navigations write only expiring protocol state. Approval itself is a
// Session/CSRF/recent-auth POST; resume additionally requires the approved interaction cookie.
// Details may pin an anonymous interaction's first owner; it creates no Grant or credential.
const OAUTH_NAVIGATIONS = new Set(["OauthController.authorize", "OauthController.resume", "OauthController.details"]);
// Ambient Session cookies cannot authorize it.
const BEARER_ATTEMPT_RECOVERY = "SourceOperationsController.status";

const SRC_ROOT = fileURLToPath(new URL("../src", import.meta.url));
const TSCONFIG = resolve(dirname(fileURLToPath(import.meta.url)), "../tsconfig.json");

/** One TypeScript program over the whole of `src/`, with Drizzle's declarations behind it. */
const TIMEOUT_MS = 120_000;

const HANDLERS_ALLOWED_TO_CHANGE_STATE: ReadonlyMap<string, string> = new Map([
  [
    "AuthController.callback",
    "the OIDC callback is a cross-site top-level navigation and cannot be a POST; it is @Public() " +
      "and authorised by a single-use state + PKCE verifier, not by an ambient cookie",
  ],
  [
    "OauthCallbackController.callback",
    "the one Source OAuth callback, and a cross-site top-level navigation for the same reason; it is " +
      "@Public() and authorised by a single-use server-side " +
      "oauth_states row burned in one conditional write, not by an ambient cookie — which on a " +
      "top-level redirect SameSite=Lax would attach anyway, buying nothing",
  ],
]);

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
  return found.sort();
}

function compilerOptions(): ts.CompilerOptions {
  const configFile = ts.readConfigFile(TSCONFIG, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, dirname(TSCONFIG));
  return { ...parsed.options, noEmit: true, composite: false, declaration: false, incremental: false };
}

function decoratorNames(node: ts.Node): string[] {
  if (!ts.canHaveDecorators(node)) return [];
  return (ts.getDecorators(node) ?? []).map((decorator) => {
    const expression = ts.isCallExpression(decorator.expression) ? decorator.expression.expression : decorator.expression;
    return expression.getText();
  });
}

interface Handler {
  readonly key: string;
  readonly httpMethod: string;
  readonly isPublic: boolean;
  readonly declaration: ts.MethodDeclaration;
}

const HTTP_METHOD_DECORATORS = new Set(["Get", "Post", "Put", "Patch", "Delete", "All", "Head", "Options"]);

const program = ts.createProgram(sourceFiles(), compilerOptions());
const checker = program.getTypeChecker();

function handlers(): Handler[] {
  const found: Handler[] = [];
  for (const file of program.getSourceFiles()) {
    if (file.isDeclarationFile) continue;
    if (!resolve(file.fileName).startsWith(SRC_ROOT)) continue;

    ts.forEachChild(file, (node) => {
      if (!ts.isClassDeclaration(node) || !node.name) return;
      if (!decoratorNames(node).includes("Controller")) return;

      for (const member of node.members) {
        if (!ts.isMethodDeclaration(member) || !ts.isIdentifier(member.name)) continue;
        const names = decoratorNames(member);
        const httpMethod = names.find((name) => HTTP_METHOD_DECORATORS.has(name));
        if (!httpMethod) continue;
        found.push({
          key: `${node.name.text}.${member.name.text}`,
          httpMethod,
          isPublic: names.includes("Public") || decoratorNames(node).includes("Public"),
          declaration: member,
        });
      }
    });
  }
  return found.sort((a, b) => a.key.localeCompare(b.key));
}

/**
 * A call that changes a row. Recognised by **where the callee is declared** — inside `drizzle-orm`
 * — rather than by its name, so a `Map.delete` or a local `update()` helper is not mistaken for a
 * database write and a renamed wrapper cannot hide one.
 */
function isWriteCall(node: ts.CallExpression): boolean {
  const target = node.expression;
  if (!ts.isPropertyAccessExpression(target)) return false;

  const symbol = checker.getSymbolAtLocation(target.name);
  const declarations = symbol?.declarations ?? [];
  if (!declarations.some((declaration) => declaration.getSourceFile().fileName.includes("drizzle-orm"))) return false;

  const name = target.name.text;
  if (name === "insert" || name === "update" || name === "delete") {
    const argument = node.arguments[0];
    const symbol = argument && checker.getSymbolAtLocation(argument);
    const table = symbol && (symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol);
    if (table?.declarations?.some((declaration) =>
      ts.isVariableDeclaration(declaration) && declaration.name.getText() === "billingRequestBudget" &&
      resolve(declaration.getSourceFile().fileName) === join(SRC_ROOT, "modules/billing/billing.table.ts"))) return false;
    return true;
  }
  // The raw-SQL hatch: a mutating statement is a write however it is spelled.
  if (name === "execute") return /\b(insert|update|delete|truncate|drop|alter|create)\b/i.test(node.getText());
  return false;
}

function bodyOf(declaration: ts.Node): ts.Node | undefined {
  return (declaration as { body?: ts.Node }).body;
}

/** Depth-first over the call graph, cycle-safe, stopping at the first write it can reach. */
function reachesWrite(declaration: ts.Node, seen = new Set<ts.Node>()): boolean {
  if (seen.has(declaration)) return false;
  seen.add(declaration);

  const body = bodyOf(declaration);
  if (!body) return false;

  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isCallExpression(node)) {
      if (isWriteCall(node)) {
        found = true;
        return;
      }
      const callee = ts.isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression;
      const symbol = checker.getSymbolAtLocation(callee);
      for (const target of symbol?.declarations ?? []) {
        if (!resolve(target.getSourceFile().fileName).startsWith(SRC_ROOT)) continue;
        if (reachesWrite(target, seen)) {
          found = true;
          return;
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(body);
  return found;
}

describe("no GET ever changes state", () => {
  const all = handlers();
  const writers = new Map(all.map((handler) => [handler.key, reachesWrite(handler.declaration)]));

  it("found the controllers and their handlers", () => {
    expect(all.length).toBeGreaterThan(4);
    expect(all.filter((handler) => handler.httpMethod === "Get").length).toBeGreaterThan(2);
  });

  it(
    "can see a write when there is one — the analysis is not vacuous",
    () => {
      // The positive control. Without it, a call graph that resolved nothing would report "no GET
      // writes" for the same reason it would report "nothing writes at all", and the suite would
      // stay green while the invariant stopped being checked.
      const stateChanging = all.filter((handler) => handler.httpMethod !== "Get" && writers.get(handler.key));
      expect(stateChanging.map((handler) => handler.key).length).toBeGreaterThan(0);
      expect(writers.get("AuthController.callback")).toBe(true);
      expect(writers.get("BillingController.checkout")).toBe(true);
    },
    TIMEOUT_MS,
  );

  it(
    "finds no GET handler that can reach a database write, other than the ones named here",
    () => {
      const offenders = all
        .filter((handler) => handler.httpMethod === "Get" && writers.get(handler.key))
        .map((handler) => handler.key)
        .filter((key) => !HANDLERS_ALLOWED_TO_CHANGE_STATE.has(key) && !OAUTH_NAVIGATIONS.has(key) && key !== BEARER_ATTEMPT_RECOVERY);

      expect(offenders).toEqual([]);
    },
    TIMEOUT_MS,
  );

  it("confines the exception to the unauthenticated surface — a guarded GET may never write", () => {
    for (const key of HANDLERS_ALLOWED_TO_CHANGE_STATE.keys()) {
      const handler = all.find((candidate) => candidate.key === key);
      expect(handler, `${key} is on the exception list but is not a registered handler`).toBeDefined();
      // The rule this preserves: a state-changing GET is only ever safe when nothing ambient
      // authorises it. `@Public()` is what says no cookie is read as a credential.
      expect(handler?.isPublic, `${key} may only change state while it is @Public()`).toBe(true);
      expect(HANDLERS_ALLOWED_TO_CHANGE_STATE.get(key)?.length ?? 0).toBeGreaterThan(40);
    }
  });
  it("confines attempt recovery to explicit application bearer permission", () => {
    expect(Reflect.getMetadata(PLATFORM_SCOPE_METADATA, SourceOperationsController)).toBe("sources:execute");
    expect(all.find(handler => handler.key === BEARER_ATTEMPT_RECOVERY)?.isPublic).toBe(false);
  });

  it("keeps the exception list to the two routes the protocol forces", () => {
    // Both are OAuth callbacks and there is no third kind of cross-site top-level navigation that
    // writes. A fourth entry here is a design change, not a chore.
    expect([...HANDLERS_ALLOWED_TO_CHANGE_STATE.keys()]).toEqual([
      "AuthController.callback",
      "OauthCallbackController.callback",
    ]);
  });
  it("allows billing navigation to spend provider quota without changing business rows", () => {
    expect(writers.get("BillingController.portalRedirect")).toBe(false);
    expect(writers.get("BillingController.invoiceRedirect")).toBe(false);
  });

  it("proves the Dashboard's connect reads write nothing, browse included", () => {
    // The one that could plausibly have gone the other way. `GET /connections/:id/browse` resolves a
    // Connection, opens its credential and calls a provider through the Source Runtime — and must
    // still not touch a row, because the selection it helps a user assemble is written by
    // `PUT …/config` and by nothing else.
    // `list` was a fourth until the connect surface moved under `/api/dashboard/*` and the collection
    // became the dashboard's own, which the reads above already cover.
    for (const key of ["ConnectionsController.browse", "ConnectionsController.catalog", "ConnectionsController.one"]) {
      expect(all.some((handler) => handler.key === key), `${key} is not a registered handler`).toBe(true);
      expect(writers.get(key), `${key} must not reach a database write`).toBe(false);
    }
  });
});
