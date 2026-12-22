import { accessEffectFor } from "../src/modules/billing/access.operations.js";
import type { Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bootstrap } from "../src/main.api.js";
import { SENSITIVE_OPERATIONS, gatingFor } from "../src/modules/identity/step-up.operations.js";

/**
 * **The list, and the inventory that keeps it honest**.
 *
 * Two halves, and the second one is the reason this file exists:
 *
 * Asserted **by
 *    name**, including the never-gated column, because §6 records that column as a decision and
 *    "tightened later by habit" is the failure it was written against. Gating one of them means
 *    editing an assertion that quotes the ADR, which is a conversation rather than a reflex;
 * 2. every route this server registers appears in the list. Add a route, forget the line, the build
 *    goes red — which is what stops a future sensitive endpoint from arriving quietly ungated.
 */

const ENV_KEYS = [
  "NODE_ENV",
  "API_PORT",
  "API_HOST",
  "DATABASE_URL",
  "PUBLIC_ORIGIN",
  // Validated at boot: a shell carrying a private resolver or a stray
  // allowlist must not decide whether this file's app boots.
  "OUTBOUND_GUARD_ALLOW",
  "OUTBOUND_DNS_SERVERS",
] as const;
let savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string>>;

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.NODE_ENV = "development";
  process.env.API_PORT = "0";
  // Loopback, because port 0 alone is not isolation: a socket is *(address, port)*, so an
  // unspecified bind and a `127.0.0.1` bind on one number both succeed and the more specific one
  // takes the traffic [`test/support/ephemeral-server.ts`; `harness-ports.test.ts`].
  process.env.API_HOST = "127.0.0.1";
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

interface ExpressLayer {
  readonly route?: { readonly path?: unknown; readonly methods?: Record<string, boolean> };
}

/**
 * The routes Express actually has, read off the router the adapter is holding. Nest registers every
 * route with its controller prefix already applied, so `route.path` here is the same string
 * `step-up.operations.ts` writes down.
 */
function registeredRoutes(instance: unknown): { method: string; path: string }[] {
  const candidate = instance as { router?: { stack?: ExpressLayer[] }; _router?: { stack?: ExpressLayer[] } };
  const stack = candidate.router?.stack ?? candidate._router?.stack;
  if (!stack) throw new Error("could not reach the express router — its private shape changed");

  const routes: { method: string; path: string }[] = [];
  for (const layer of stack) {
    const path = layer.route?.path;
    if (typeof path !== "string") continue;
    for (const [method, enabled] of Object.entries(layer.route?.methods ?? {})) {
      if (enabled && method !== "_all") routes.push({ method: method.toUpperCase(), path });
    }
  }
  return routes;
}

describe("the sensitive-operation list", () => {
  function gatingOf(id: string): string | undefined {
    return SENSITIVE_OPERATIONS.find((operation) => operation.id === id)?.gating;
  }

  it("gates every operation in §6's left-hand column", () => {
    expect(gatingOf("mint-setup-code")).toBe("step-up");
    expect(gatingOf("edit-device-scope")).toBe("step-up");
    expect(gatingFor("PUT", "/api/dashboard/devices/d/scope")).toBe("step-up");
    expect(gatingOf("disconnect-connection")).toBe("step-up");
    expect(gatingOf("delete-account")).toBe("step-up");
  });

  it("gates neither pasted-credential route, by the owner's call", () => {
    // ⚠ Not inherited from `connect-connection` — there is no consent screen on this path — but
    // decided on its own: they were `step-up` and the gate was taken out. Asserted by id *and* by
    // route, because the two failure modes are different: a decision quietly flipped, and a decision
    // that stopped matching the path it was written for.
    expect(gatingOf("connect-connection-with-token")).toBe("never");
    expect(gatingOf("reconnect-connection-with-token")).toBe("never");
    expect(gatingFor("POST", "/api/dashboard/connections/token")).toBe("never");
    expect(gatingFor("POST", "/api/dashboard/connections/019fcd00-0000-7000-8000-00000000dead/token")).toBe("never");
    // And the OAuth create beside it is untouched: the two routes exist precisely so that one
    // decision cannot silently become the other's.
    expect(gatingFor("POST", "/api/dashboard/connections")).toBe("never");
  });

  it("gates minting a pairing link and not reading the pairing state", () => {
    // With the token routes ungated, the mint is what keeps a bot
    // connected from a stolen session from collecting anything. By id and by route, as above.
    expect(gatingOf("create-pairing-link")).toBe("step-up");
    expect(gatingOf("read-own-pairing")).toBe("never");
    expect(gatingFor("POST", "/api/dashboard/connections/019fcd00-0000-7000-8000-00000000dead/pairing")).toBe("step-up");
    expect(gatingFor("GET", "/api/dashboard/connections/019fcd00-0000-7000-8000-00000000dead/pairing")).toBe("never");
  });

  it("gates the owner gate's switch in both directions", () => {
    // One route, one decision: turning it on is gated too, because gating is per route.
    expect(gatingOf("switch-owner-gate")).toBe("step-up");
    expect(gatingFor("PUT", "/api/dashboard/connections/019fcd00-0000-7000-8000-00000000dead/pairing")).toBe("step-up");
  });

  it("never gates reading the group list [telegram-connector spec §4.11]", () => {
    // Read-only, and no credential in the answer. By id and by route, as above.
    expect(gatingOf("read-own-group-list")).toBe("never");
    expect(gatingFor("GET", "/api/dashboard/connections/019fcd00-0000-7000-8000-00000000dead/admissions")).toBe("never");
  });

  it("never gates the Owner's Leave on the group list", () => {
    // It only narrows what is collected, and adding the bot again undoes it.
    expect(gatingOf("leave-own-group")).toBe("never");
    expect(
      gatingFor("POST", "/api/dashboard/connections/019fcd00-0000-7000-8000-00000000dead/admissions/019fcd00-0000-7000-8000-00000000beef/leave"),
    ).toBe("never");
  });

  it("gates none of the Vault's SSH key routes [postgres-connector spec §6.3]", () => {
    // Nothing leaves — every answer is a public key — and retiring is repaired by installing the current
    // line. By id and by route, as above.
    for (const id of ["read-own-vault-ssh-key", "ensure-vault-ssh-key", "regenerate-vault-ssh-key", "retire-vault-ssh-key"]) {
      expect(gatingOf(id), `${id} must be listed and never gated`).toBe("never");
    }
    expect(gatingFor("GET", "/api/dashboard/vault/ssh-key")).toBe("never");
    expect(gatingFor("POST", "/api/dashboard/vault/ssh-key")).toBe("never");
    expect(gatingFor("POST", "/api/dashboard/vault/ssh-key/regenerate")).toBe("never");
    expect(gatingFor("DELETE", "/api/dashboard/vault/ssh-key/previous")).toBe("never");
  });

  it("gates none of §6's right-hand column, which is a decision and not an oversight", () => {
    // "A defensive action that stops working in the moment it is needed is not a control."
    expect(gatingOf("revoke-application")).toBe("never");
    expect(gatingOf("revoke-device-token")).toBe("never");
    expect(gatingOf("terminate-all-sessions")).toBe("never");
    expect(gatingOf("log-out")).toBe("never");
    // "The provider's own consent screen *is* the verification."
    expect(gatingOf("connect-connection")).toBe("never");
    // "Ordinary use, not an account modification."
    expect(gatingOf("read-own-files")).toBe("never");
    expect(gatingOf("change-in-source-selections")).toBe("never");
    // The dashboard's sibling of `revoke-device-token`, and it belongs in the same column for the
    // same reason: cancelling destroys a credential rather than creating one,
    // and it is what a person reaches for the moment a code has gone somewhere it should not have.
    expect(gatingOf("cancel-setup-code")).toBe("never");
  });

  it("gates none of the Dashboard API's reads — a blank screen is not a security control", () => {
    // Four entries rather than a `/api/dashboard/*` wildcard, because an inventory cannot have one:
    // a future read would inherit a decision nobody made for it.
    for (const id of ["read-connections", "read-connection", "read-devices", "read-account", "read-applications"]) {
      expect(gatingOf(id), `${id} must be listed and never gated`).toBe("never");
    }
  });

  it("moved two routes under /api/dashboard without moving their gating [dashboard spec §5.1]", () => {
    // The whole return on the list being *data*: a path can change without anybody re-deciding
    // whether the operation behind it is sensitive. The old paths answer nothing at all now, and
    // that is asserted too — a stale entry would silently gate a route that no longer exists while
    // leaving the real one ungated.
    expect(gatingFor("POST", "/api/dashboard/setup-codes")).toBe("step-up");
    expect(gatingFor("POST", "/setup-codes")).toBeUndefined();
    expect(gatingFor("POST", "/api/dashboard/devices/019fcd00-0000-7000-8000-00000000dead/revoke")).toBe("never");
    expect(gatingFor("POST", "/devices/019fcd00-0000-7000-8000-00000000dead/revoke")).toBeUndefined();
  });

  it("gates disconnecting a Connection, on the path the dashboard finally gave it", () => {
    // It is the one entry
    // whose `why` also changed.
    expect(gatingFor("POST", "/api/dashboard/connections/019fcd00-0000-7000-8000-00000000dead/disconnect")).toBe(
      "step-up",
    );
    // And nothing near it is gated by accident — reading the same Connection is not disconnecting it.
    expect(gatingFor("GET", "/api/dashboard/connections/019fcd00-0000-7000-8000-00000000dead")).toBe("never");
  });

  it("carries a reason for every entry, and no duplicate route", () => {
    const keys = SENSITIVE_OPERATIONS.filter((op) => op.route).map((op) => `${op.route?.method} ${op.route?.path}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(new Set(SENSITIVE_OPERATIONS.map((op) => op.id)).size).toBe(SENSITIVE_OPERATIONS.length);
    for (const operation of SENSITIVE_OPERATIONS) {
      expect(operation.why.length).toBeGreaterThan(20);
    }
  });

  it("matches a path parameter rather than only a literal path", () => {
    // The landmine this closes: the first gated route with an id in its path would otherwise stop
    // matching the list at runtime — and stop being gated — with every test still green.
    expect(gatingFor("POST", "/api/auth/logout")).toBe("never");
    expect(gatingFor("POST", "/api/dashboard/setup-codes")).toBe("step-up");
    expect(gatingFor("post", "/api/dashboard/setup-codes")).toBe("step-up");
    expect(gatingFor("GET", "/api/dashboard/setup-codes")).toBeUndefined();
    // Not the same operation: `…/setup-codes/<id>/cancel` is its own entry and is never gated, so a
    // prefix match here would be the failure this segment-wise comparison exists to prevent.
    expect(gatingFor("POST", "/api/dashboard/setup-codes/extra")).toBeUndefined();
    expect(gatingFor("POST", "/nothing-of-the-sort")).toBeUndefined();
  });
});

describe("the endpoint inventory", () => {
  it("has an entry for every registered route", async () => {
    const app = await bootstrap();
    try {
      const routes = registeredRoutes(app.getHttpAdapter().getInstance());
      expect(routes.length).toBeGreaterThan(0);

      expect(routes.filter((route) => accessEffectFor(route.method, route.path) === undefined)).toEqual([]);
      const unlisted = routes.filter((route) => gatingFor(route.method, route.path) === undefined);
      expect(
        unlisted,
        "every route needs one line in src/modules/identity/step-up.operations.ts saying whether " +
          "the route must declare its step-up policy",
      ).toEqual([]);
    } finally {
      await app.close();
      const server = app.getHttpServer() as Server;
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
