import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DASHBOARD_CONNECTION_STATES } from "@moat8/contract";

/**
 * Which is about the built bundle and therefore has nowhere else to live.
 *
 * - **Property 3 — no component calls `fetch`.** Data access is one layer, with one place that
 *   knows about cookies, CSRF and errors.
 *
 * It scans **source with comments stripped**, because a comment naming a call is documentation and
 * a call in code is the defect. The scan is deliberately syntactic: it catches the mistake somebody
 * makes in a hurry, not one somebody hides.
 */

const SRC = fileURLToPath(new URL("../src", import.meta.url));

/** The two files allowed to call `fetch`. */
const REQUEST = join(SRC, "api", "request.ts");

/**
 * **The second wire-edge file, and it was one until sign-in by email**.
 *
 * `POST /api/auth/email/request` and `POST /api/auth/email/confirm` are made by somebody with **no
 * session**, so there is no CSRF cookie to echo — `mutate()` reads its absence as a session that has
 * ended and would publish that to a person who never had one. Their protection is the server's
 * `Origin` check (`platform/http/csrf.ts`), which applies to every state-changing request and needs
 * nothing the browser was not given.
 *
 * Putting them through a third export of `request.ts` was refused: the shape asserted below — *two
 * functions and no third* — is what makes "a state-changing call without the CSRF echo" a call that
 * cannot be written, and a `post()` beside `mutate()` retires that property for every
 * authenticated call in the app. A separate door that only two public sign-in routes go through
 * keeps the exception visible and countable: **it is one file, and this list is where a second one
 * would have to be argued for.**
 *
 * What the scans below still hold: no *component* calls `fetch` (both allowed files are the data
 * layer), and no other transport exists anywhere.
 */
const PUBLIC_POST = join(SRC, "api", "public-post.ts");

/**
 * **The third, and it streams**. The help assistant answers
 * `POST /assistant/chat` with a `text/event-stream`, which `mutate` — one JSON body through one
 * schema — cannot read. It is held to `mutate`'s rules rather than exempted from them: it sends the
 * CSRF echo, ends the session on a `401`, and exports one function whose path is fixed, so it is not
 * a second way to make an arbitrary write (the test below holds it to that).
 */
const ASSISTANT_STREAM = join(SRC, "api", "assistant-stream.ts");

const WIRE_EDGE: readonly string[] = [REQUEST, PUBLIC_POST, ASSISTANT_STREAM];

function sourceFiles(extensions: readonly string[]): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (extensions.some((extension) => entry.name.endsWith(extension))) found.push(full);
    }
  };
  walk(SRC);
  return found;
}

/**
 * Removes `/* … *\/` and `// …`. Crude on purpose: it truncates a line at the first `//`, which
 * mangles a URL inside a string literal and is harmless here — a URL is not a `fetch` call.
 */
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
}

describe("no component calls fetch [spec §3.1 property 3]", () => {
  it("calls fetch in no file outside the wire edge", () => {
    const files = sourceFiles([".ts", ".tsx"]).filter((file) => !WIRE_EDGE.includes(file));
    expect(files.length).toBeGreaterThan(10);

    for (const file of files) {
      const source = withoutComments(readFileSync(file, "utf8"));
      expect(/\bfetch\s*\(/.test(source), `${relative(SRC, file)} calls fetch directly`).toBe(false);
    }
  });
});

/**
 * Every state-changing request carries the CSRF header.** That it *is*
 * carried is `test/request.test.ts`'s; this is the other half. no second way to send one.
 */
describe("no second transport [spec §8, §10 invariant 2]", () => {
  /**
   * `fetch` is not the only way out of a page, and the other two are exactly the ones somebody
   * reaches for when `fetch` is inconvenient: `sendBeacon` for "tell the server on unload", and
   * `XMLHttpRequest` for a synchronous call or an upload progress bar. Neither can be made to carry
   * the CSRF echo by `request.ts`, because neither goes through it.
   */
  it("leaves no other transport in the app at all", () => {
    for (const file of sourceFiles([".ts", ".tsx"])) {
      const source = withoutComments(readFileSync(file, "utf8"));
      for (const transport of ["sendBeacon", "XMLHttpRequest", "EventSource"]) {
        expect(source.includes(transport), `${relative(SRC, file)} uses ${transport}`).toBe(false);
      }
    }
  });
});

/* ── Invariant 3: no internal state string reaches the browser  ───────────────── */

const DIST_ASSETS = fileURLToPath(new URL("../dist/assets", import.meta.url));

/**
 * The built JavaScript, concatenated. **This check tests a build artifact**, so it only means
 * anything after `pnpm --filter @moat8/web build`.
 *
 * Absent bundle, absent check: skipped locally with the reason in the test's own name, and a hard
 * failure under CI, which is the same shape `describeIntegration` and the integration project's
 * `global-setup.ts` already use for "the thing this needs was not there".
 */
function builtBundle(): string | null {
  if (!existsSync(DIST_ASSETS)) return null;
  const scripts = readdirSync(DIST_ASSETS).filter((name) => name.endsWith(".js"));
  if (scripts.length === 0) return null;
  return scripts.map((name) => readFileSync(join(DIST_ASSETS, name), "utf8")).join("\n");
}

/**
 * **The Source Runtime's outcome vocabulary, as five words that can mean nothing else.**
 *
 * `apps/api/src/modules/ingestion/source-outcome.ts` declares eight, and three of them are not
 * assertable against a bundle by a string search — not because the check is weak, but because the
 * words are genuinely ambiguous in a browser:
 *
 * - **`forbidden`** is a member of `apiErrorCodeSchema`. It is *supposed* to be in the bundle: the
 *   union is in `packages/contract` and `copy.ts` has a sentence for it.
 * - **`retry`** is TanStack Query's own option name, and `copy.failure.retry` is the *Try again*
 *   label's key.
 * - **`fatal`** is zod's flag on an issue (`issue.fatal`), which ships inside `zod` itself.
 *
 * Asserting those three would fail on every build for reasons that have nothing to do with this
 * invariant, and a check somebody has to add exceptions to weekly is a check somebody deletes. The
 * five below have no other meaning in any dependency this app has, so their absence is decisive.
 */
const RUNTIME_OUTCOMES_THAT_CAN_MEAN_NOTHING_ELSE = [
  "throttled",
  "credentialStale",
  "needsReconnect",
  "cursorInvalid",
  "itemGone",
] as const;

/**
 * `disconnected` is not on the wire.
 */
const INTERNAL_STATE_STRINGS = [...DASHBOARD_CONNECTION_STATES, "disconnected"] as const;

/**
 * Shipped copy that uses one of those words in its ordinary English sense, not as a Connection's
 * state [backlog 42]. Listed by the exact phrase, so a new sentence still has to be added here on
 * purpose.
 */
const ORDINARY_COPY = ["Your Pro plan is active."] as const;

/**
 * Every occurrence of `word` in the bundle whose immediate neighbours make it **part of a longer
 * run of prose** rather than a bare token.
 *
 * This is the subtlety the invariant lives or dies on. `connecting`, `needs_reconnect` and `active`
 * are *legitimately* in the bundle. So "the bundle does not contain them" would be red on every build and
 * would have to be deleted; and "the bundle contains them" proves nothing at all.
 *
 * What the check asserts instead is what the invariant *means*: **no shipped string has one of them
 * embedded in a sentence.** A bare `` `active` `` or a key `{connecting:` passes; `"still
 * connecting"` or `"state: needs_reconnect"` does not, because a letter, a digit or a space on
 * either side is what separates a token from prose.
 *
 * ⚠ **What it cannot see**, stated rather than implied: a component rendering `{connection.state}`
 * produces no literal at all, and no string search over any artifact will ever find it. The checks
 * that cover *that* are `test/copy.test.ts` (no internal state string is printable from the copy
 * module) and `test/sources-screen.test.tsx`.
 * This one covers the case those cannot: a string that reached the bundle from somewhere other than
 * the copy module.
 */
function prosaicOccurrences(bundle: string, word: string): string[] {
  const found: string[] = [];
  const pattern = new RegExp(`\\b${word}\\b`, "g");
  const isProse = (character: string | undefined): boolean =>
    character !== undefined && /[A-Za-z0-9_ ]/.test(character);

  for (let match = pattern.exec(bundle); match !== null; match = pattern.exec(bundle)) {
    const before = bundle[match.index - 1];
    const after = bundle[match.index + word.length];
    if (isProse(before) || isProse(after)) found.push(bundle.slice(match.index - 60, match.index + 60));
  }
  return found;
}
