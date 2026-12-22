import { connectFailureReasonSchema, connectReturnSearchSchema } from "@moat8/contract";
import { describe, expect, it } from "vitest";

/**
 * **What the callback puts in the address bar, read back by the screen it lands on.**
 *
 * `GET /oauth/callback` answers a `302` to `/sources/<id>?connect=ok`,
 * `…?connect=failed&reason=<code>` or `/?connect=failed&reason=<code>`
 * [`oauth-callback.controller.ts`'s `#landing`]. The SPA parses that with this schema in its routes'
 * `validateSearch`, which is why the one property worth a test is **tolerance**: a value neither
 * half of this repo wrote — an old link, a hand-edited URL, a scanner — must mean *no banner*, and
 * never a screen that refuses to render. A `validateSearch` that throws takes the whole route down.
 */

describe("connectReturnSearchSchema", () => {
  it("reads the successful return", () => {
    expect(connectReturnSearchSchema.parse({ connect: "ok" })).toEqual({ connect: "ok", reason: undefined });
  });

  it("reads every refusal the callback can produce", () => {
    for (const reason of connectFailureReasonSchema.options) {
      expect(connectReturnSearchSchema.parse({ connect: "failed", reason })).toEqual({ connect: "failed", reason });
    }
  });

  it("says nothing at all for an address that carries neither", () => {
    expect(connectReturnSearchSchema.parse({})).toEqual({ connect: undefined, reason: undefined });
  });

  it("drops an outcome this build does not know instead of refusing the screen", () => {
    expect(connectReturnSearchSchema.parse({ connect: "maybe" })).toEqual({ connect: undefined, reason: undefined });
  });

  it("drops a reason this build does not know and keeps the outcome", () => {
    // A newer server growing a seventh reason must degrade to *something did not work*, not to a
    // white page. The banner branches totally over the union and falls back on `undefined`.
    expect(connectReturnSearchSchema.parse({ connect: "failed", reason: "quota_exhausted" })).toEqual({
      connect: "failed",
      reason: undefined,
    });
  });

  it("ignores everything else in the query string", () => {
    // The SPA's own params travel here too, and a `z.object` strips rather than refusing.
    expect(connectReturnSearchSchema.parse({ connect: "ok", page: "2", utm_source: "mail" })).toEqual({
      connect: "ok",
      reason: undefined,
    });
  });

  it("survives a query string that is not an object at all", () => {
    for (const nonsense of [undefined, null, "connect=ok", 7]) {
      expect(() => connectReturnSearchSchema.parse(nonsense)).not.toThrow();
    }
  });
});
