import { describe, expect, it } from "vitest";
import { mintEmailSignInToken, openEmailSignInToken } from "../src/modules/identity/email-sign-in-token.js";
import { shortenAddress } from "../src/modules/identity/step-up-email.service.js";
import {
  STEP_UP_EMAIL_TOKEN_TTL_MS,
  isStepUpBrowserNonce,
  mintStepUpBrowserNonce,
  mintStepUpEmailToken,
  openStepUpEmailToken,
  stepUpBrowserHash,
} from "../src/modules/identity/step-up-email-token.js";
import { ApiError } from "../src/platform/http/api-error.js";

/**
 * **The step-up link's credential**: the sign-in link's primitive, a
 * different label, a session and browser binding. What each case holds is one property the integration test
 * (`step-up-doors.test.ts`) relies on without re-proving.
 */

const SECRET = "a-session-secret-that-is-long-enough-for-tests";
const BINDING = {
  sessionId: "0192f000-0000-7000-8000-000000000001",
  accountId: "0192f000-0000-7000-8000-000000000002",
  browser: stepUpBrowserHash(mintStepUpBrowserNonce()),
};

function codeOf(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    if (error instanceof ApiError) return (error.getResponse() as { error: string }).error;
    throw error;
  }
  return undefined;
}

describe("the step-up link's token", () => {
  it("opens to the session and Account it was minted for, and lives fifteen minutes", () => {
    const now = new Date("2026-09-29T10:00:00.000Z");
    const minted = mintStepUpEmailToken(BINDING, SECRET, now);

    const opened = openStepUpEmailToken(minted.token, SECRET, now);

    expect(opened).toMatchObject(BINDING);
    expect(opened.jti).toBe(minted.jti);
    expect(opened.expiresAt.getTime() - now.getTime()).toBe(STEP_UP_EMAIL_TOKEN_TTL_MS);
  });

  it("is expired only when it is really ours and ran out", () => {
    const minted = mintStepUpEmailToken(BINDING, SECRET, new Date(Date.now() - STEP_UP_EMAIL_TOKEN_TTL_MS - 1));

    expect(codeOf(() => openStepUpEmailToken(minted.token, SECRET))).toBe("link_expired");
    const middle = Math.floor(minted.token.length / 2);
    const tampered = `${minted.token.slice(0, middle)}${minted.token[middle] === "A" ? "B" : "A"}${minted.token.slice(middle + 1)}`;
    expect(codeOf(() => openStepUpEmailToken(tampered, SECRET))).toBe("invalid_token");
    expect(codeOf(() => openStepUpEmailToken(minted.token, `${SECRET}-other`))).toBe("invalid_token");
  });

  it("is not a sign-in link, and a sign-in link is not one — in both directions", () => {
    const signIn = mintEmailSignInToken("ada@example.com", SECRET);
    const stepUp = mintStepUpEmailToken(BINDING, SECRET);

    expect(codeOf(() => openStepUpEmailToken(signIn.token, SECRET))).toBe("invalid_token");
    expect(codeOf(() => openEmailSignInToken(stepUp.token, SECRET))).toBe("invalid_token");
  });

  it("carries the browser nonce's hash, never the nonce, and knows a nonce's shape", () => {
    const nonce = mintStepUpBrowserNonce();
    const minted = mintStepUpEmailToken({ ...BINDING, browser: stepUpBrowserHash(nonce) }, SECRET);

    expect(openStepUpEmailToken(minted.token, SECRET).browser).toBe(stepUpBrowserHash(nonce));
    expect(openStepUpEmailToken(minted.token, SECRET).browser).not.toBe(nonce);
    expect(isStepUpBrowserNonce(nonce)).toBe(true);
    expect(isStepUpBrowserNonce(undefined)).toBe(false);
    expect(isStepUpBrowserNonce("short")).toBe(false);
    expect(isStepUpBrowserNonce(`${nonce.slice(1)};`)).toBe(false);
  });

  it("says where to look without printing the whole address", () => {
    expect(shortenAddress("alice@demo-workspace.ai")).toBe("a…@demo-workspace.ai");
    expect(shortenAddress("not-an-address")).toBe("your email address");
  });
});
