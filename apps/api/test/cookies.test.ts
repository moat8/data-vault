import { describe, expect, it } from "vitest";
import { expireCookie, readCookie, serializeCookie } from "../src/platform/http/cookies.js";

/**
 * Cookie attributes are **startup invariants**, so these tests are about the
 * serializer honouring what it is given — not about it deciding anything. The `Secure`/`__Host-`
 * decision itself is asserted in `config.test.ts`, at boot, where it belongs.
 */

const BASE = { name: "__Host-session", value: "token", path: "/", httpOnly: true, secure: true } as const;

describe("serializeCookie", () => {
  it("emits Path, SameSite, HttpOnly and Secure, and never a Domain", () => {
    const header = serializeCookie({ ...BASE, sameSite: "Lax" });

    expect(header).toBe("__Host-session=token; Path=/; SameSite=Lax; HttpOnly; Secure");
    // The `__Host-` prefix forbids `Domain`, and that is half of what the prefix buys: no
    // subdomain can widen or overwrite the cookie.
    expect(header).not.toContain("Domain");
  });

  it("writes SameSite explicitly, so Chrome's Lax-allowing-unsafe window never opens", () => {
    // That two-minute window applies only to cookies with *no* SameSite at all.
    expect(serializeCookie({ ...BASE, sameSite: "Lax" })).toContain("SameSite=Lax");
  });

  it("omits Secure when the config says so — development over plain HTTP", () => {
    expect(serializeCookie({ ...BASE, name: "session", secure: false, sameSite: "Lax" })).not.toContain("Secure");
  });

  it("carries Max-Age only when one was given", () => {
    expect(serializeCookie({ ...BASE, sameSite: "Lax" })).not.toContain("Max-Age");
    expect(serializeCookie({ ...BASE, sameSite: "Lax", maxAge: 600 })).toContain("Max-Age=600");
  });
});

describe("expireCookie", () => {
  it("repeats the attributes a browser matches on, or the cookie survives the expiry", () => {
    const header = expireCookie({ name: "__Host-session", path: "/", httpOnly: true, secure: true, sameSite: "Lax" });

    expect(header).toContain("__Host-session=;");
    expect(header).toContain("Path=/");
    expect(header).toContain("Secure");
    expect(header).toContain("Max-Age=0");
    expect(header).toContain("Expires=Thu, 01 Jan 1970");
  });
});

describe("readCookie", () => {
  it("finds a cookie among several", () => {
    expect(readCookie("a=1; __Host-session=abc; b=2", "__Host-session")).toBe("abc");
  });

  it("does not match on a prefix or a suffix of the name", () => {
    expect(readCookie("__Host-session_signin=abc", "__Host-session")).toBeUndefined();
    expect(readCookie("x__Host-session=abc", "__Host-session")).toBeUndefined();
  });

  it("treats an absent, empty or valueless cookie as absent", () => {
    expect(readCookie(undefined, "session")).toBeUndefined();
    expect(readCookie("", "session")).toBeUndefined();
    expect(readCookie("session=", "session")).toBeUndefined();
    expect(readCookie("session", "session")).toBeUndefined();
  });
});
