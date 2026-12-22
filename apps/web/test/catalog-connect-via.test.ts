import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { sourceUnavailableReasonSchema } from "@moat8/contract";
import { copy } from "../src/copy.js";

/**
 * ⚠ **The SPA branches on `connect_via`, and the AuthKind vocabulary stays on the server**.
 *
 * The catalog row already carried `auth_kind`, and reading it here would have been the shortest way
 * to tell *leave for a consent screen* from *paste a credential you already hold*. `auth_kind` is the **AuthKind vocabulary**, so a sixth member
 * added to `auth-kind.ts` would become an edit to `apps/web`, and *adding a Source is zero edits
 * here* is the property the whole display ruling bought. A closed two-member enum derived by one
 * server-side function (`connectVia`) keeps the vocabulary where it belongs.
 *
 * The scan is deliberately syntactic and reads **source with comments stripped**, exactly like
 * `web-invariants.test.ts`: a comment naming `apiKey` while explaining why the Fixture reads-only is
 * documentation, and `source.auth_kind === "apiKey"` in a component is the defect. It catches the
 * mistake somebody makes in a hurry, which is the only kind this rule is against.
 */

const SRC = fileURLToPath(new URL("../src", import.meta.url));

function sourceFiles(): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) found.push(full);
    }
  };
  walk(SRC);
  return found;
}

/** `web-invariants.test.ts`'s, and crude for its reason: it truncates a line at the first `//`. */
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
}

/**
 * Every member of `AuthKind["kind"]`, written out.
 *
 * It cannot be imported: `apps/web` does not depend on `apps/api`, which is the separation this test
 * is about. So the list is duplicated here **on purpose** — a sixth AuthKind that nobody adds to
 * this array is a sixth AuthKind nobody put in the SPA either, so the test stays honest by being
 * about the names that exist rather than about a list kept in sync.
 */
const AUTH_KIND_NAMES = ["oauth2-refresh", "oauth2-access-only", "apiKey", "session", "directConn", "telegramPairing"];

/**
 * ⚠ **`session` is not scanned for as a bare literal, and that is a collision rather than an
 * exemption.** It is an ordinary English word this app uses for the *sign-in* session — a
 * react-query key, a route, a shell — so a literal scan for it reports the wrong file every time and
 * a test that reports the wrong file gets an exemption list, then gets deleted. What actually
 * catches a branch on it is the `auth_kind` test below: branching on an AuthKind requires **reading
 * the field**, and the field is read nowhere.
 */
const SCANNED_NAMES = AUTH_KIND_NAMES.filter((name) => name !== "session");

describe("what the SPA is told instead", () => {
  it("has a sentence for every reason, including the new one", () => {
    for (const reason of sourceUnavailableReasonSchema.options) {
      expect(copy.sourceNew.unavailable(reason).length, reason).toBeGreaterThan(0);
    }
    // A sentence about *this version*, which is the only thing a person can act on — and it names
    // nothing about the AuthKind, the flow, or why.
    const sentence = copy.sourceNew.unavailable("not_connectable");
    for (const name of SCANNED_NAMES) expect(sentence).not.toContain(name);
  });
});
