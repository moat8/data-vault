import { describe, expect, it } from "vitest";
import {
  CONNECT_FLOW_COOKIE_MAX_FLOWS,
  connectFlowCookieHeader,
  holdsConnectFlow,
} from "../src/modules/connections/connect-flow-cookie.js";
// The name is derived in `platform/config` beside the session.
import { connectFlowCookieNameFor } from "../src/platform/config/config.schema.js";

/**
 * **The second piece of evidence a connect flow carries**  — tested as a pure function, the way `sealed-cookie.test.ts` tests the mechanism under
 * it. `integration/connect-path.test.ts` performs the attack this exists for and shows it refused;
 * this pins the shape.
 */

const NAME = "session_connect";
const SECRET = "a-test-session-secret-that-is-long-enough";
const NOW = new Date("2026-08-06T12:00:00Z");
const TEN_MINUTES = 10 * 60 * 1000;

function aCookieFor(states: readonly string[], secret = SECRET): string {
  let header = "";
  for (const state of states) {
    header = connectFlowCookieHeader({
      name: NAME,
      secure: false,
      secret,
      presented: valueOf(header),
      state,
      expiresAt: new Date(NOW.getTime() + TEN_MINUTES),
      now: NOW,
    });
  }
  return valueOf(header) ?? "";
}

/** The `Cookie:` header a browser would send back, from the `Set-Cookie` we produced. */
function valueOf(setCookie: string): string | undefined {
  if (setCookie === "") return undefined;
  return setCookie.split(";")[0];
}

describe("connectFlowCookieNameFor", () => {
  it("derives from the session cookie's name, so the __Host- prefix cannot drift away", () => {
    // Asserted over
    // the session cookie's resolved name. cover this cookie too, with no fourth variable.
    expect(connectFlowCookieNameFor("__Host-session")).toBe("__Host-session_connect");
    expect(connectFlowCookieNameFor("session")).toBe("session_connect");
  });
});

describe("the attributes", () => {
  it("is HttpOnly, Lax, Path=/ and never carries a Domain", () => {
    const header = connectFlowCookieHeader({
      name: "__Host-session_connect",
      secure: true,
      secret: SECRET,
      presented: undefined,
      state: "one",
      expiresAt: new Date(NOW.getTime() + TEN_MINUTES),
      now: NOW,
    });

    expect(header).toContain("HttpOnly");
    expect(header).toContain("Secure");
    expect(header).toContain("Path=/");
    // `Strict` is refused by name: the provider's redirect back is a cross-site top-level
    // navigation, and a `Strict` cookie would not arrive — which would refuse every flow.
    expect(header).toContain("SameSite=Lax");
    expect(header).not.toContain("Domain=");
    expect(header).toContain(`Max-Age=${TEN_MINUTES / 1000}`);
  });

  it("does not put the state in the clear", () => {
    const header = connectFlowCookieHeader({
      name: NAME,
      secure: false,
      secret: SECRET,
      presented: undefined,
      state: "a-recognisable-state-value",
      expiresAt: new Date(NOW.getTime() + TEN_MINUTES),
      now: NOW,
    });

    expect(header).not.toContain("a-recognisable-state-value");
  });
});

describe("holdsConnectFlow", () => {
  it("recognises the flow this browser started", () => {
    expect(holdsConnectFlow({ name: NAME, presented: aCookieFor(["one"]), secret: SECRET, state: "one", now: NOW })).toBe(true);
  });

  it("answers false the same way for absent, unsealable, foreign and simply-not-listed", () => {
    // ⚠ One refusal for every way of saying no, exactly as unknown/expired/replayed are one
    // `link_expired`: a public route that distinguished them would answer questions about values it
    // was handed. All four of these become `wrong_browser`.
    const held = aCookieFor(["one"]);

    expect(holdsConnectFlow({ name: NAME, presented: undefined, secret: SECRET, state: "one", now: NOW })).toBe(false);
    expect(
      holdsConnectFlow({ name: NAME, presented: "session_connect=v1.not.a.cookie", secret: SECRET, state: "one", now: NOW }),
    ).toBe(false);
    expect(
      holdsConnectFlow({ name: NAME, presented: aCookieFor(["one"], "a-different-secret-of-adequate-length"), secret: SECRET, state: "one", now: NOW }),
    ).toBe(false);
    expect(holdsConnectFlow({ name: NAME, presented: held, secret: SECRET, state: "another", now: NOW })).toBe(false);
  });

  it("stops honouring a flow once its own ten minutes are up, whatever the browser did with Max-Age", () => {
    // The expiry is sealed *inside* the payload as well as set on the cookie, so a browser that
    // ignores `Max-Age` gains nothing — the same belt and braces `SignInCookiePayload` uses.
    const held = aCookieFor(["one"]);
    const later = new Date(NOW.getTime() + TEN_MINUTES + 1);

    expect(holdsConnectFlow({ name: NAME, presented: held, secret: SECRET, state: "one", now: later })).toBe(false);
  });

  it("carries several flows at once, so a second tab does not break the first", () => {
    const held = aCookieFor(["first", "second", "third"]);

    for (const state of ["first", "second", "third"]) {
      expect(holdsConnectFlow({ name: NAME, presented: held, secret: SECRET, state, now: NOW })).toBe(true);
    }
  });

  it("evicts the oldest past the cap, so the cookie cannot be grown without bound", () => {
    const states = Array.from({ length: CONNECT_FLOW_COOKIE_MAX_FLOWS + 3 }, (_, index) => `flow-${index}`);
    const held = aCookieFor(states);

    // The newest `CONNECT_FLOW_COOKIE_MAX_FLOWS` survive; the three before them are gone.
    const kept = states.slice(-CONNECT_FLOW_COOKIE_MAX_FLOWS);
    for (const state of kept) {
      expect(holdsConnectFlow({ name: NAME, presented: held, secret: SECRET, state, now: NOW })).toBe(true);
    }
    for (const state of states.slice(0, 3)) {
      expect(holdsConnectFlow({ name: NAME, presented: held, secret: SECRET, state, now: NOW })).toBe(false);
    }
  });

  it("prunes an expired entry rather than carrying it forward for ever", () => {
    const old = connectFlowCookieHeader({
      name: NAME,
      secure: false,
      secret: SECRET,
      presented: undefined,
      state: "stale",
      expiresAt: new Date(NOW.getTime() + TEN_MINUTES),
      now: NOW,
    });
    const later = new Date(NOW.getTime() + TEN_MINUTES + 1);
    const fresh = connectFlowCookieHeader({
      name: NAME,
      secure: false,
      secret: SECRET,
      presented: valueOf(old),
      state: "fresh",
      expiresAt: new Date(later.getTime() + TEN_MINUTES),
      now: later,
    });

    expect(holdsConnectFlow({ name: NAME, presented: valueOf(fresh), secret: SECRET, state: "fresh", now: later })).toBe(true);
    expect(holdsConnectFlow({ name: NAME, presented: valueOf(fresh), secret: SECRET, state: "stale", now: later })).toBe(false);
  });
});
