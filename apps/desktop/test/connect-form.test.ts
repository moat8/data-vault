import { describe, expect, it } from "vitest";
import { validateConnect } from "../src/renderer/connect-form.js";

const REQUIRED = "A Setup code is required.";

describe("validateConnect", () => {
  it("passes when a setup code is present (name and folder are optional)", () => {
    expect(validateConnect({ setupCode: "M8-4F2K-9QX7-K4TP" })).toBeNull();
  });

  it("fails when the setup code is missing", () => {
    expect(validateConnect({ setupCode: "" })).toBe(REQUIRED);
  });

  it("treats whitespace-only input as missing (it is trimmed)", () => {
    expect(validateConnect({ setupCode: "   " })).toBe(REQUIRED);
  });

  /**
   * **Non-empty is the whole rule, and that is the decision — not an omission.**
   *
   * The dashboard shows `M8-XXXX-XXXX-XXXX`, and the server is what decides whether a code is real:
   * it uppercases, drops everything outside `[0-9A-Z]`, strips a leading `M8` when fourteen
   * characters remain, and looks up the digest. A shape check here would be a second copy of that
   * rule, in a renderer that ships on its own release cadence — and the failure it produces is the
   * expensive kind: a code the server would have accepted, refused before it was ever sent, with no
   * server log to explain it. Everything below is something a person plausibly pastes, and every
   * one of them is the server's to judge.
   */
  it("refuses nothing but emptiness — the server is the authority on a code's validity", () => {
    for (const pasted of [
      "M8-4F2K-9QX7-K4TP",
      "  M8-4F2K-9QX7-K4TP  ", // pasted with the newline a browser selection drags along
      "m8-4f2k-9qx7-k4tp", // typed in lower case
      "M84F2K9QX7K4TP", // hyphens dropped by hand
      "4F2K9QX7K4TP", // the canonical form, without the display prefix
      "M8 4F2K 9QX7 K4TP", // spaces where the hyphens were
    ]) {
      expect(validateConnect({ setupCode: pasted }), pasted).toBeNull();
    }
  });
});
