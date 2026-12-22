import { HttpException } from "@nestjs/common";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AnalyticsService } from "../src/platform/analytics/analytics.js";
import type { AppConfig } from "../src/platform/config/config.schema.js";
import type { ConfigService } from "../src/platform/config/config.service.js";
import type { DatabaseService } from "../src/platform/db/database.module.js";
import { seal } from "../src/platform/http/sealed-cookie.js";
import {
  AuthController,
  type EmailSignInConfirmDto,
  type EmailSignInRequestDto,
} from "../src/modules/identity/auth.controller.js";
import { EmailSignInMailer, ehloName, smtpTransportOptions } from "../src/modules/identity/email-sign-in.mailer.js";
import { main as smtpCheck } from "../src/main.smtp-check.js";
import {
  EmailSignInRateLimit,
  MAX_REQUESTS_PER_ADDRESS_PER_MINUTE,
  MAX_REQUESTS_PER_IP_PER_MINUTE,
} from "../src/modules/identity/email-sign-in-rate-limit.js";
import {
  EMAIL_SIGN_IN_TOKEN_TTL_MS,
  mintEmailSignInToken,
  openEmailSignInToken,
} from "../src/modules/identity/email-sign-in-token.js";
import { EmailSignInService, normalizeEmail } from "../src/modules/identity/email-sign-in.service.js";
import type { GoogleOidcService } from "../src/modules/identity/google-oidc.service.js";
import type { LoopsService } from "../src/modules/identity/loops.service.js";
import { ApiError } from "../src/platform/http/api-error.js";
import { logsDuring } from "./support/captured-logs.js";
import type { SessionService } from "../src/modules/identity/session.service.js";
import type { StepUpEmailService } from "../src/modules/identity/step-up-email.service.js";
import type { SignInService } from "../src/modules/identity/sign-in.service.js";
import { EmailSignInTokensRepository } from "../src/modules/identity/unscoped/email-sign-in-tokens.repository.js";

/**
 * **Sign-in by email**.
 *
 * Three properties, and each one is a decision rather than coverage:
 *
 * 1. **The token.** Expired, replayed and malformed each get their own answer, and a sealed value
 *    from elsewhere in this system — the sign-in `state` cookie, which opens with the same key — is
 *    refused rather than half-understood.
 * 2. **`request` is not an oracle.** It answers the same way for an address it will mail and for one
 *    it will not, and the per-address limit is silent by construction.
 * 3. **The link the tester needs.** In development with no relay, one line on stdout, in the exact
 *    shape the local userflow greps for.
 *
 * None of it needs a database: `request` writes nothing at all, and the one write `confirm`
 * makes is the `jti` insert, asserted here against its `23505` rather than against Postgres — the
 * integration project is the orchestrator's and does not run here.
 */

const SECRET = "an-email-sign-in-secret-that-is-long-enough";
const ORIGIN = "https://vault.test";

interface Refusal {
  readonly status: number;
  readonly code: string;
}

function refusalFrom(error: unknown): Refusal {
  // Rethrown rather than reported: an ordinary `Error` reaching a caller that expected an envelope
  // is a different bug from the wrong code, and collapsing the two would hide it.
  if (!(error instanceof HttpException)) throw error;
  return { status: error.getStatus(), code: (error.getResponse() as { error: string }).error };
}

function refuses(run: () => unknown): Refusal {
  try {
    run();
  } catch (error) {
    return refusalFrom(error);
  }
  throw new Error("expected a refusal, and the call returned");
}

async function refusesAsync(run: () => Promise<unknown>): Promise<Refusal> {
  try {
    await run();
  } catch (error) {
    return refusalFrom(error);
  }
  throw new Error("expected a refusal, and the call resolved");
}

function configOf(overrides: Partial<AppConfig>): ConfigService {
  return {
    config: {
      isDevelopment: true,
      sessionSecret: SECRET,
      publicOrigin: ORIGIN,
      smtp: undefined,
      // Only read by `AuthController.#csrfCookieHeader`, reached from the controller-level tests
      // below when a session is actually issued — not by anything in `EmailSignInService`.
      csrfCookie: { name: "session_csrf", secure: false },
      ...overrides,
    },
  } as unknown as ConfigService;
}

interface TokenStore {
  readonly database: DatabaseService;
  /** Every `values(...)` the repository inserted, in order. */
  readonly inserted: Record<string, unknown>[];
  /** How many times the compensation deleted a row. */
  readonly releases: () => number;
  /** Whether a `jti` is currently spent, which is what `409 link_used` is decided by. */
  readonly isSpent: (jti: string) => boolean;
}

/**
 * `email_sign_in_tokens` as a `Set`, with the one behaviour that matters: the unique index.
 *
 * A second insert of a live `jti` raises Postgres's own `23505`, which is what `burn` reads as
 * "already spent". `delete` empties it — the fake holds one link at a time, which is all any test
 * here puts in it, so there is no condition to interpret.
 */
function tokenStore(options: { readonly onInsert?: (jti: string) => void } = {}): TokenStore {
  const spent = new Set<string>();
  const inserted: Record<string, unknown>[] = [];
  let releases = 0;

  const database = {
    db: {
      insert: () => ({
        values: async (values: Record<string, unknown>) => {
          const jti = String(values.jti);
          options.onInsert?.(jti);
          // The shape the live stack throws, not a bare pg error: Drizzle wraps the driver error in a
          // `DrizzleQueryError` and the `23505` sits in `cause`. A fake that put `code` on the top level
          // let a predicate that read only the top level pass here and answer `500` on the real stack.
          if (spent.has(jti)) {
            throw Object.assign(new Error("Failed query: insert into \"email_sign_in_tokens\""), {
              cause: Object.assign(new Error("duplicate key value"), { code: "23505" }),
            });
          }
          spent.add(jti);
          inserted.push(values);
        },
      }),
      delete: () => ({
        where: async () => {
          releases += 1;
          spent.clear();
        },
      }),
    },
  } as unknown as DatabaseService;

  return { database, inserted, releases: () => releases, isSpent: (jti) => spent.has(jti) };
}

function signInStub(seen: string[], refuse?: () => never): SignInService {
  return {
    resolveByEmail: async (email: string) => {
      seen.push(email);
      if (refuse) refuse();
      return { accountId: "account-1", vaultId: "vault-1", created: false };
    },
  } as unknown as SignInService;
}

/** The service as it is wired in production, with the real limiter and the real mailer. */
function serviceOf(options: {
  readonly config?: Partial<AppConfig>;
  readonly store?: TokenStore;
  readonly resolved?: string[];
  readonly refuseResolve?: () => never;
  readonly mailer?: EmailSignInMailer;
}): EmailSignInService {
  const config = configOf(options.config ?? {});
  return new EmailSignInService(
    config,
    (options.store ?? tokenStore()).database,
    options.mailer ?? new EmailSignInMailer(config),
    new EmailSignInRateLimit(),
    signInStub(options.resolved ?? [], options.refuseResolve),
  );
}

/** Analytics that sends nothing — the sign-in events have their own suite (`integration/sign-in-events.test.ts`). */
const silentAnalytics = { capture: () => undefined } as unknown as AnalyticsService;
const silentLoops = { signedUp: async () => undefined } as unknown as LoopsService;

/** A mailer whose relay refuses, which is a state the dev VM has actually been in [D7]. */
function refusingMailer(): EmailSignInMailer {
  return {
    isConfigured: true,
    send: async () => {
      throw new Error("550 5.7.1 Invalid credentials for relay");
    },
  } as unknown as EmailSignInMailer;
}

/** Everything the mailer writes while `run` is in flight. The dev link is stdout, never the logger. */
async function capturingStdout(run: () => Promise<unknown>): Promise<string[]> {
  const written: string[] = [];
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    written.push(String(chunk));
    return true;
  });
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
  return written;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the sealed token [D4]", () => {
  it("round-trips the address and a fresh jti, and seals both out of sight", () => {
    const minted = mintEmailSignInToken("ada@example.com", SECRET);

    expect(openEmailSignInToken(minted.token, SECRET)).toEqual({
      email: "ada@example.com",
      jti: minted.jti,
      expiresAt: minted.expiresAt,
      tipsOptOut: false,
    });
    expect(minted.token).not.toContain("ada@example.com");
    // Two links for one address are two different links — the jti is what `confirm` burns.
    expect(mintEmailSignInToken("ada@example.com", SECRET).jti).not.toBe(minted.jti);
  });

  it("seals the tips opt-out with the address", () => {
    const minted = mintEmailSignInToken("ada@example.com", SECRET, new Date(), { tipsOptOut: true });
    expect(openEmailSignInToken(minted.token, SECRET).tipsOptOut).toBe(true);
  });

  it("lives fifteen minutes and then answers 410, not 400", () => {
    const now = new Date("2026-09-03T10:00:00.000Z");
    const minted = mintEmailSignInToken("ada@example.com", SECRET, now);
    expect(minted.expiresAt.getTime() - now.getTime()).toBe(EMAIL_SIGN_IN_TOKEN_TTL_MS);

    const oneSecondBefore = new Date(minted.expiresAt.getTime() - 1_000);
    expect(openEmailSignInToken(minted.token, SECRET, oneSecondBefore).email).toBe("ada@example.com");

    // The distinction is the whole point: "this ran out" is a sentence a person can act on, and it
    // is only ever said about a token this server really did mint.
    expect(refuses(() => openEmailSignInToken(minted.token, SECRET, minted.expiresAt))).toEqual({
      status: 410,
      code: "link_expired",
    });
  });

  it("answers 400 for anything it did not mint, in one shape", () => {
    const minted = mintEmailSignInToken("ada@example.com", SECRET);
    const [version, iv, tag, ciphertext] = minted.token.split(".");
    const flipped = Buffer.from(ciphertext ?? "", "base64url");
    flipped[0] = (flipped[0] ?? 0) ^ 0xff;

    for (const token of [
      "",
      "not-a-token",
      minted.token.slice(0, 20),
      [version, iv, tag, flipped.toString("base64url")].join("."),
      // Another deploy's key, which is also what a rotated `SESSION_SECRET` looks like.
      seal({ purpose: "email-sign-in", email: "ada@example.com", jti: "j", exp: Date.now() + 60_000 }, "another-secret-long-enough-to-key"),
    ]) {
      expect(refuses(() => openEmailSignInToken(token, SECRET))).toEqual({ status: 400, code: "invalid_token" });
    }
  });

  it("refuses a sealed value from elsewhere in this system — domain separation, not shape luck", () => {
    // ⚠ The sign-in `state` cookie is sealed with the *same key* [`sealed-cookie.ts`], so it opens
    // cleanly here. `purpose` is what refuses it; without that check this would depend on two
    // unrelated payloads never happening to share a field name.
    const signInCookie = seal({ state: "s", codeVerifier: "v", expiresAt: Date.now() + 60_000 }, SECRET);
    expect(refuses(() => openEmailSignInToken(signInCookie, SECRET))).toEqual({
      status: 400,
      code: "invalid_token",
    });

    const wrongPurpose = seal(
      { purpose: "password-reset", email: "ada@example.com", jti: "j", exp: Date.now() + 60_000 },
      SECRET,
    );
    expect(refuses(() => openEmailSignInToken(wrongPurpose, SECRET))).toEqual({
      status: 400,
      code: "invalid_token",
    });
  });

  it("refuses a sealed value that is not an object at all, with 400 rather than a TypeError", () => {
    // `unseal` returns whatever `JSON.parse` produced. Nothing in this codebase seals a bare value
    // today, so this is unreachable without the key — and it is one comparison, versus a `500` from
    // reading a property off `null` the day something does.
    for (const payload of [null, 42, "a string", ["a", "list"]]) {
      expect(refuses(() => openEmailSignInToken(seal(payload, SECRET), SECRET))).toEqual({
        status: 400,
        code: "invalid_token",
      });
    }
  });

  it("calls an unconfigured server unconfigured, rather than calling the link invalid", () => {
    // Reachable only on a development boot with no `SESSION_SECRET` — outside development it is
    // required at boot. The point is diagnostic symmetry: minting answers this cause with a `500`,
    // and opening used to answer it with `invalid_token`, so the same misconfiguration read as "your
    // link is bad" on one side of the flow and "the server is broken" on the other.
    expect(refuses(() => openEmailSignInToken("v1.a.b.c", undefined))).toEqual({
      status: 500,
      code: "internal_error",
    });
  });
});

describe("request answers the same way whoever asks [D3]", () => {
  it("resolves for every address, and mails each of them once", async () => {
    const service = serviceOf({});

    const written = await capturingStdout(async () => {
      await service.request({ email: "ada@example.com", clientIp: "10.0.0.1" });
      await service.request({ email: "nobody@example.com", clientIp: "10.0.0.1" });
    });

    // Two addresses, one of which would have an Account and one of which would not — and nothing
    // about the answer or the observable behaviour tells them apart.
    expect(written).toHaveLength(2);
  });

  it("normalises the address before it does anything with it [D2]", async () => {
    const service = serviceOf({});

    const written = await capturingStdout(async () => {
      // Mixed case and no padding — what a real body can carry. `emailSignInRequestSchema` is
      // `z.email()`, which refuses a padded address outright, so the trim half of `normalizeEmail`
      // is belt-and-braces rather than a path with traffic; it is asserted directly below instead of
      // being smuggled in through a body the wire would have rejected.
      await service.request({ email: "Ada@Example.COM", clientIp: "10.0.0.1" });
    });

    // The exact line the local userflow greps out of `docker compose logs api` [D6, f1].
    expect(written[0]).toMatch(/^email-sign-in link: \S+\n$/);
    const url = new URL((written[0] ?? "").replace("email-sign-in link: ", "").trim());
    expect(url.origin).toBe(ORIGIN);
    expect(url.pathname).toBe("/app/sign-in/email");
    // The link, and therefore the address sealed inside it, carries the normalised form.
    expect(openEmailSignInToken(url.searchParams.get("token") ?? "", SECRET).email).toBe("ada@example.com");

    // Both halves D2 asks for, at the one function that performs them.
    expect(normalizeEmail("  Ada@Example.COM  ")).toBe("ada@example.com");
  });

  it("still answers 200 when the relay refuses — D3 has three answers and 500 is not one", async () => {
    // The exact state the dev VM was in before the relay allowlist landed [D7]:
    // `550 5.7.1 Invalid credentials for relay`. Before this, the person on "check your inbox" got
    // `internal_error`, which is the SPA's unknown-failure branch.
    const service = serviceOf({ mailer: refusingMailer() });

    await expect(service.request({ email: "ada@example.com", clientIp: "10.0.0.1" })).resolves.toBeUndefined();
  });

  it("logs a failed delivery without the recipient, relay text or connector-like content", async () => {
    const mailer = { isConfigured: true, send: async () => {
      throw Object.assign(new Error("smtp-secret private-document-title ada@private.test\r\nforged line"), { code: "ECONNREFUSED" });
    } } as unknown as EmailSignInMailer;
    const { logs } = await logsDuring(() => serviceOf({ mailer }).request({ email: "ada@private.test", clientIp: "10.0.0.1" }));
    expect(logs).toContain("email_sign_in_delivery");
    expect(logs).toContain("ECONNREFUSED");
    for (const secret of ["ada", "private.test", "smtp-secret", "private-document-title", "forged line", "10.0.0.1"]) expect(logs).not.toContain(secret);
  });

  it("stops mailing one address after five a minute, and still answers 200 [f4]", async () => {
    const service = serviceOf({});

    const written = await capturingStdout(async () => {
      for (let attempt = 0; attempt < MAX_REQUESTS_PER_ADDRESS_PER_MINUTE + 1; attempt += 1) {
        // Every one of these resolves. A throw here would be the refusal that tells a stranger
        // somebody has been asking about this address — the IP is varied so the loud limit below
        // cannot be what stopped the sixth.
        await service.request({ email: "ada@example.com", clientIp: `10.0.0.${attempt}` });
      }
    });

    expect(written).toHaveLength(MAX_REQUESTS_PER_ADDRESS_PER_MINUTE);
  });

  it("refuses out loud per IP, because there the caller is what is being limited", async () => {
    const service = serviceOf({});
    let refusal: Refusal | undefined;

    await capturingStdout(async () => {
      for (let attempt = 0; attempt < MAX_REQUESTS_PER_IP_PER_MINUTE; attempt += 1) {
        await service.request({ email: `person-${attempt}@example.com`, clientIp: "10.0.0.9" });
      }
      refusal = await refusesAsync(() => service.request({ email: "one-more@example.com", clientIp: "10.0.0.9" }));
    });

    expect(refusal).toEqual({ status: 429, code: "rate_limited" });
  });

  it("answers 503 outside development when there is no relay, and never prints a link [D5, D6]", async () => {
    const service = serviceOf({ config: { isDevelopment: false } });
    let refusal: Refusal | undefined;

    const written = await capturingStdout(async () => {
      refusal = await refusesAsync(() => service.request({ email: "ada@example.com", clientIp: "10.0.0.1" }));
    });

    expect(refusal).toEqual({ status: 503, code: "email_sign_in_unavailable" });
    expect(written).toEqual([]);
  });
});

describe("confirm spends the link exactly once [D3, D4]", () => {
  it("burns the jti and hands the address to the one place Accounts are resolved", async () => {
    const store = tokenStore();
    const resolved: string[] = [];
    const service = serviceOf({ store, resolved });
    const minted = mintEmailSignInToken("ada@example.com", SECRET);

    expect(await service.confirm({ token: minted.token, clientIp: "10.0.0.1" })).toEqual({
      accountId: "account-1",
      vaultId: "vault-1",
      created: false,
      // The one thing `resolveByEmail` never had: the `jti` this call just burned, so a caller whose
      // own next step fails can still undo it.
      jti: minted.jti,
    });
    expect(store.inserted).toEqual([{ id: expect.any(String), jti: minted.jti, expiresAt: minted.expiresAt }]);
    expect(resolved).toEqual(["ada@example.com"]);
  });

  it("answers 409 on the second click — the unique index decides, not a read [f2]", async () => {
    const store = tokenStore();
    const resolved: string[] = [];
    const service = serviceOf({ store, resolved });
    const minted = mintEmailSignInToken("ada@example.com", SECRET);

    await service.confirm({ token: minted.token, clientIp: "10.0.0.1" });

    expect(await refusesAsync(() => service.confirm({ token: minted.token, clientIp: "10.0.0.1" }))).toEqual({
      status: 409,
      code: "link_used",
    });
    // And the second click resolved nothing: the burn is in front of the Account, so a replayed link
    // cannot reach the branch that creates one.
    expect(resolved).toEqual(["ada@example.com"]);
    // Nor did the refusal release it: `409` must not hand the link back.
    expect(store.releases()).toBe(0);
    expect(store.isSpent(minted.jti)).toBe(true);
  });

  it("releases the jti when the resolve fails, so a failure that created nothing spends nothing", async () => {
    // The concrete case: a new address arriving from an IP that has used up
    // `RegistrationRateLimit`'s ten Accounts an hour. `resolveByEmail` refuses with `429`, its
    // transaction wrote nothing — and before the compensation existed, the link was gone anyway and
    // a replacement could not be obtained from the same network for an hour.
    const store = tokenStore();
    const service = serviceOf({
      store,
      refuseResolve: () => {
        throw new ApiError(429, "rate_limited", "Too many accounts have been created from this network recently.");
      },
    });
    const minted = mintEmailSignInToken("ada@example.com", SECRET);

    expect(await refusesAsync(() => service.confirm({ token: minted.token, clientIp: "10.0.0.1" }))).toEqual({
      status: 429,
      code: "rate_limited",
    });
    // The caller sees the original refusal, and the link is unspent — clicking it again once the
    // window has passed works, rather than answering `409` about a sign-in that never happened.
    expect(store.releases()).toBe(1);
    expect(store.isSpent(minted.jti)).toBe(false);
  });

  it("does not touch the database for a token it could not open [f3]", async () => {
    const store = tokenStore();
    const service = serviceOf({ store });

    expect(await refusesAsync(() => service.confirm({ token: "not-a-token", clientIp: "10.0.0.1" }))).toEqual({
      status: 400,
      code: "invalid_token",
    });
    expect(store.inserted).toEqual([]);
  });

  it("lets a real database error through rather than reading it as a spent link", async () => {
    // `burn` answers `false` for `23505` and for nothing else. A connection failure read as "already
    // used" would tell somebody their working link was spent.
    const store = tokenStore({
      onInsert: () => {
        throw Object.assign(new Error("connection terminated"), { code: "57P01" });
      },
    });
    const repository = new EmailSignInTokensRepository(store.database.db);

    await expect(repository.burn({ jti: "j", expiresAt: new Date() })).rejects.toThrow("connection terminated");
  });
});

/** A minimal `HttpRequest`-shaped object — same-origin, `POST`, one caller. */
function postFrom(ip: string): { headers: Record<string, string>; query: Record<string, unknown>; ip: string } {
  return { headers: { origin: ORIGIN }, query: {}, ip };
}

describe("the controller closes the gap confirm() cannot [codex audit round 2, item 1]", () => {
  it("releases the jti when issuing the session throws, so a retried link still works", async () => {
    // `AuthController` constructed directly — a plain class, no Nest runtime needed to call one
    // method on it — with the one real collaborator (`EmailSignInService`) and stubs for the two
    // this path never reaches (`oidc`, `signIn`, both Google's) and the one made to fail
    // (`sessions`).
    const store = tokenStore();
    const emailSignIn = serviceOf({ store });
    const minted = mintEmailSignInToken("ada@example.com", SECRET);

    const sessions = {
      issue: async () => {
        throw new Error("the database went away mid-write");
      },
    } as unknown as SessionService;

    const controller = new AuthController(
      {} as GoogleOidcService,
      {} as SignInService,
      emailSignIn,
      sessions,
      configOf({}),
      {} as StepUpEmailService,
      silentAnalytics,
      silentLoops,
    );
    const response = { setHeader: () => undefined };

    await expect(
      controller.confirmEmailSignIn(
        postFrom("10.0.0.1"),
        { token: minted.token } as EmailSignInConfirmDto,
        response as never,
      ),
    ).rejects.toThrow("the database went away mid-write");

    // The Account exists — `confirm()` resolved it before `sessions.issue` ever ran — but the link
    // is unspent, so clicking it again lands a working sign-in instead of `409 link_used`.
    expect(store.isSpent(minted.jti)).toBe(false);
    expect(store.releases()).toBe(1);
  });

  it("leaves a used link used when the session issues cleanly — the release is conditional", async () => {
    // The negative case for the fix above: a compensation that fired unconditionally would un-spend
    // every successful sign-in too, which is the single-use property this whole flow exists for.
    const store = tokenStore();
    const emailSignIn = serviceOf({ store });
    const minted = mintEmailSignInToken("ada@example.com", SECRET);

    const sessions = {
      issue: async () => ({ sessionId: "s-1", token: "t", expiresAt: new Date(Date.now() + 1000) }),
      sessionCookieHeader: () => "session=t",
    } as unknown as SessionService;

    const controller = new AuthController(
      {} as GoogleOidcService,
      {} as SignInService,
      emailSignIn,
      sessions,
      configOf({}),
      {} as StepUpEmailService,
      silentAnalytics,
      silentLoops,
    );
    const response = { setHeader: () => undefined };

    await expect(
      controller.confirmEmailSignIn(
        postFrom("10.0.0.1"),
        { token: minted.token } as EmailSignInConfirmDto,
        response as never,
      ),
    ).resolves.toEqual({ signedIn: true });

    expect(store.isSpent(minted.jti)).toBe(true);
    expect(store.releases()).toBe(0);
  });
});

describe("request sets Retry-After on its own 429 [codex audit round 2, item 3]", () => {
  it("echoes details.retry_after_seconds onto the header, since no route policy will", async () => {
    // This `429` never reaches `rate-limit.interceptor.ts` — `rate-limit.operations.ts` says `"none"`
    // for this route on purpose [`email-sign-in-rate-limit.ts`'s header] — so nothing else on the
    // response path sets `Retry-After`, and it has to happen here or not at all.
    const service = serviceOf({});
    const controller = new AuthController(
      {} as GoogleOidcService,
      {} as SignInService,
      service,
      {} as SessionService,
      configOf({}),
      {} as StepUpEmailService,
      silentAnalytics,
      silentLoops,
    );
    const headers: Record<string, string> = {};
    const response = {
      setHeader: (name: string, value: string) => {
        headers[name] = value;
      },
    };

    await capturingStdout(async () => {
      for (let attempt = 0; attempt < MAX_REQUESTS_PER_IP_PER_MINUTE; attempt += 1) {
        await controller.requestEmailSignIn(
          postFrom("10.0.0.9"),
          { email: `person-${attempt}@example.com` } as EmailSignInRequestDto,
          response as never,
        );
      }
      await expect(
        controller.requestEmailSignIn(
          postFrom("10.0.0.9"),
          { email: "one-more@example.com" } as EmailSignInRequestDto,
          response as never,
        ),
      ).rejects.toMatchObject({ response: { error: "rate_limited" } });
    });

    // Not a fixed number — wall-clock, not a fake one — but it has to be the window's own bound.
    const seconds = Number(headers["retry-after"]);
    expect(seconds).toBeGreaterThan(0);
    expect(seconds).toBeLessThanOrEqual(60);
  });

  it("sets nothing for a 200 — the header answers a refusal, not every response", async () => {
    const service = serviceOf({});
    const controller = new AuthController(
      {} as GoogleOidcService,
      {} as SignInService,
      service,
      {} as SessionService,
      configOf({}),
      {} as StepUpEmailService,
      silentAnalytics,
      silentLoops,
    );
    const headers: Record<string, string> = {};
    const response = {
      setHeader: (name: string, value: string) => {
        headers[name] = value;
      },
    };

    await capturingStdout(() =>
      controller.requestEmailSignIn(
        postFrom("10.0.0.1"),
        { email: "ada@example.com" } as EmailSignInRequestDto,
        response as never,
      ),
    );

    expect(headers["retry-after"]).toBeUndefined();
  });
});

describe("the relay is greeted with our own domain [D7]", () => {
  it("takes the domain out of the envelope sender, with or without a display name", () => {
    expect(ehloName("Moat8 <no-reply@vault.example.test>")).toBe("vault.example.test");
    expect(ehloName("no-reply@vault.example.test")).toBe("vault.example.test");
  });

  // Greeting with the container's hostname is what the relay answered `421 4.7.0` to.
  it("yields nothing when the sender carries no domain, rather than inventing one", () => {
    expect(ehloName("no-reply")).toBeUndefined();
  });
});

describe("the relay's own TLS: STARTTLS, or implicit on 465 [on-prem package]", () => {
  const relay = { host: "smtp.example.com", user: undefined, password: undefined, from: "Moat8 <a@example.com>", plaintext: false };

  it("upgrades on 587 and refuses a relay that will not", () => {
    expect(smtpTransportOptions({ ...relay, port: 587 })).toMatchObject({ secure: false, requireTLS: true, ignoreTLS: false });
  });

  // Opened in the clear, a 465 relay says nothing until it sees a TLS hello: the greeting times out.
  it("speaks TLS from the first byte on 465", () => {
    expect(smtpTransportOptions({ ...relay, port: 465 })).toMatchObject({ secure: true, requireTLS: false });
  });

  it("attaches the login only as a pair", () => {
    expect(smtpTransportOptions({ ...relay, port: 465, user: "u", password: "p" }).auth).toEqual({ user: "u", pass: "p" });
    expect(smtpTransportOptions({ ...relay, port: 465, user: "u" }).auth).toBeUndefined();
  });

  it("stays in the clear on 465 when development asks for plain SMTP", () => {
    expect(smtpTransportOptions({ ...relay, port: 465, plaintext: true })).toMatchObject({ secure: false, ignoreTLS: true });
  });
});

describe("main.smtp-check — the installer's last question [on-prem package]", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("answers 0 with nothing to check when there is no relay", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("SMTP_HOST", undefined);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    expect(await smtpCheck()).toBe(0);
    expect(log).toHaveBeenCalledWith("smtp-check: no SMTP_HOST, nothing to check");
  });

  it("answers 1 and prints the relay's own words when it cannot be reached", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("SMTP_HOST", "127.0.0.1");
    vi.stubEnv("SMTP_PORT", "1");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(await smtpCheck()).toBe(1);
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/^smtp-check: 127\.0\.0\.1:1 refused: .*ECONNREFUSED/));
  });
});

describe("the sign-in screen asks which doors exist [on-prem package]", () => {
  const methodsOf = (overrides: Partial<AppConfig>) =>
    new AuthController(
      {} as GoogleOidcService,
      {} as SignInService,
      {} as EmailSignInService,
      {} as SessionService,
      configOf(overrides),
      {} as StepUpEmailService,
      silentAnalytics,
      silentLoops,
    ).methods();
  const relay = { host: "smtp.example.com", port: 465, user: undefined, password: undefined, from: "a@example.com", plaintext: false };

  it("offers email alone on a customer's server without Google", () => {
    expect(methodsOf({ isDevelopment: false, googleOidcClientId: undefined, smtp: relay })).toEqual({ google: false, email: true });
  });

  it("offers Google alone when there is no relay outside development", () => {
    expect(methodsOf({ isDevelopment: false, googleOidcClientId: "client", smtp: undefined })).toEqual({ google: true, email: false });
  });

  // A development boot with no relay prints the link, so its email door is open.
  it("keeps the email door open in development without a relay", () => {
    expect(methodsOf({ isDevelopment: true, googleOidcClientId: "client", smtp: undefined })).toEqual({ google: true, email: true });
  });
});
