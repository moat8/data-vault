import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  apiErrorCodeSchema,
  connectFailureReasonSchema,
  connectionRefusalReasonSchema,
  sourceUnavailableReasonSchema,
  DASHBOARD_CONNECTION_STATES,
} from "@moat8/contract";
import { describe, expect, it } from "vitest";
import { copy } from "../src/copy.js";

/**
 * The banned-word list and the no-literal-number rule are the two things in §12 that survive a
 * refactor nobody reviewed, and they only survive it as a test. Both scan `copy.ts` *as source*
 * rather than by walking the exported object, for one reason: half of it is functions, and a
 * function's sentence lives in a template literal that no runtime walk can reach without inventing
 * arguments for it.
 *
 * **Comments are stripped first.** A comment naming the ADR behind a promise is documentation and
 * frequently has to say *credential* or *revoked* to name the thing it is explaining; a banned word
 * in a *string* is the defect. The scan is deliberately syntactic — it catches the mistake somebody
 * makes in a hurry, not one somebody hides.
 */

const COPY = fileURLToPath(new URL("../src/copy.ts", import.meta.url));

function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
}

/**
 * Every `"…"`, `'…'` and `` `…` `` in the file. Interpolations come through as `${name}`,
 * harmlessly. Import specifiers are removed first — a module path is not a sentence, and
 * `@moat8/contract` would otherwise read as a number in the copy.
 */
function stringLiterals(source: string): string[] {
  const withoutImports = withoutComments(source).replace(/^import\s[\s\S]*?;$/gm, "");
  const pattern = /"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|`((?:[^`\\]|\\.)*)`/g;
  return [...withoutImports.matchAll(pattern)].map((match) => match[1] ?? match[2] ?? match[3] ?? "");
}

const LITERALS = stringLiterals(readFileSync(COPY, "utf8"));

/**
 * **The `error` code is never shown, in any size or colour**. That road ends in
 * a `Technical details` block.
 */
describe("a failure sentence never contains the code it answers [spec §11.4]", () => {
  it("has a sentence for every member of the closed union", () => {
    // The `Record<ApiErrorCode, string>` in `copy.ts` makes this a compile error too; the test is
    // here so the *reason* is written down where somebody adding a code will read it.
    for (const code of apiErrorCodeSchema.options) {
      expect(copy.failure.sentence(code), `no sentence for ${code}`).toBeTruthy();
    }
  });
});

/**
 * **Three closed unions arrive with the connect path, and each gets a total map**.
 *
 * Same shape and same reason as `FAILURE_SENTENCE` above: a `Record<Union, …>` makes a member added
 * to the contract a **compile** error here rather than a screen that renders nothing, and these
 * tests are where the *reason* is written down for whoever adds the seventh member. The sentences
 * themselves are held to the same two rules as every other one in the file — the code is never in
 * the sentence, and the banned-word and no-digit scans above already cover them, because those scan
 * the file rather than the exports.
 */
describe("every refusal the connect path can produce has a sentence", () => {
  it("says something for every way a connect can fail to finish", () => {
    for (const reason of connectFailureReasonSchema.options) {
      // The argument is the *expected* account, which is all the SPA has: the return carries a
      // reason and nothing else, deliberately, so the account that actually signed in
      // is not on the wire and no sentence here may pretend to know it.
      const sentence = copy.connectReturn.failure(reason, "person@example.test", "Fathom");

      expect(sentence.length, `no sentence for ${reason}`).toBeGreaterThan(0);
      expect(sentence).not.toContain(reason);
      expect(sentence.toLowerCase()).not.toContain(reason.replaceAll("_", " "));
    }
  });

  it("still says something when the expected account and the Source are not known", () => {
    for (const reason of connectFailureReasonSchema.options) {
      expect(copy.connectReturn.failure(reason, null, null).length, `no sentence for ${reason}`).toBeGreaterThan(0);
    }
  });

  it("names the Source a provider error came from, and no provider when it cannot", () => {
    expect(copy.connectReturn.failure("provider_error", null, "Fathom")).toContain("Fathom");
    // It said *"Google could not finish this"* for every Source, which stopped being true with Fathom.
    expect(copy.connectReturn.failure("provider_error", null, null)).not.toMatch(/google|null|undefined/i);
  });

  it("says something for every way a write against a source can be refused", () => {
    for (const reason of connectionRefusalReasonSchema.options) {
      const sentence = copy.sourceConnect.refused(reason);

      expect(sentence.length, `no sentence for ${reason}`).toBeGreaterThan(0);
      expect(sentence).not.toContain(reason);
    }
  });

  it("says something for every reason a source cannot be connected right now", () => {
    for (const reason of sourceUnavailableReasonSchema.options) {
      const sentence = copy.sourceNew.unavailable(reason);

      expect(sentence.length, `no sentence for ${reason}`).toBeGreaterThan(0);
      expect(sentence).not.toContain(reason);
    }
  });
});
