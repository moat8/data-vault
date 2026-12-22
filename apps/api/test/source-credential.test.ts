import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  SourceCredentialError,
  isSourceCredential,
  mintSourceCredentialFromStore,
  requireSourceCredential,
  revealSourceSecret,
} from "../src/modules/connections/source-credential.js";
import { sourceCredentialForTest } from "../src/modules/connections/source-credential.testing.js";

/**
 * **Who may produce a `SourceCredential`, and who may read one** — the runtime half of the property
 * `source-runtime-type-invariants.ts` proves at compile time.
 *
 * Same three-part arrangement as `vault-scope.test.ts`, deliberately: a nominal value with two
 * named doors, a grep over `src/` that keeps the doors at two, and an honest statement of what a
 * deliberate cast can still do.
 */

const SRC = fileURLToPath(new URL("../src", import.meta.url));

function filesUnderSrc(): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts")) found.push(full);
    }
  };
  walk(SRC);
  return found.sort();
}

/**
 * Block comments and `//` lines are removed before any grep below runs. Every one of these
 * assertions is about what the **code** does, and this codebase's prose talks about the very things
 * being forbidden — `/api/oauth/callback` is named in four doc comments precisely because it is not
 * built.
 */
function withoutComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

const FILES = filesUnderSrc().map((file) => ({
  path: relative(SRC, file).replaceAll("\\", "/"),
  text: withoutComments(readFileSync(file, "utf8")),
}));

const importersOf = (module: string): string[] =>
  FILES.filter((file) => file.text.includes(`from "./${module}.js"`) || file.text.includes(`/${module}.js"`)).map(
    (file) => file.path,
  );

describe("the doors that produce a SourceCredential", () => {
  it("keeps the constructor behind exactly two importers", () => {
    // `source-credential.internal.ts` holds the class. Two files may import it and no others, so
    // "who can conjure a credential?" is a one-line answer a reviewer verifies rather than a claim.
    expect(importersOf("source-credential.internal")).toEqual([
      "modules/connections/source-credential.testing.ts",
      "modules/connections/source-credential.ts",
    ]);
  });

  it("lets no file under src/ import the test door", () => {
    // A `sourceCredentialForTest` under `src/` would be a credential minted with nothing decrypted.
    const offenders = FILES.filter(
      (file) =>
        file.path !== "modules/connections/source-credential.testing.ts" &&
        file.text.includes("source-credential.testing.js"),
    ).map((file) => file.path);

    expect(offenders).toEqual([]);
  });

  it("lets exactly one file read a plaintext secret", () => {
    // ⚠ The whole custody argument in one assertion. `revealSourceSecret` turns a credential into a
    // string; one file may call it, and it turns the string into a request-signing **closure** that
    // the transport applies — so the secret never becomes a value anything else holds.
    const callers = FILES.filter(
      (file) => file.path !== "modules/connections/source-credential.ts" && /revealSourceSecret\s*\(/.test(file.text),
    ).map((file) => file.path);

    expect(callers).toEqual(["modules/ingestion/credential-authorizer.ts"]);
  });
});

describe("a SourceCredential as a value", () => {
  it("holds its secret where no property access reaches it", () => {
    const credential = sourceCredentialForTest({ secret: "hunter2", connectionId: "c-1" });

    expect(Object.keys(credential)).toEqual(["kind", "connectionId", "expiresAt"]);
    expect(JSON.stringify({ credential: undefined })).not.toContain("hunter2");
    expect(`${credential}`).toBe("SourceCredential(apiKey for connection c-1)");
    expect(revealSourceSecret(credential)).toBe("hunter2");
  });

  it("refuses to be serialised at all", () => {
    // The day somebody puts a credential in a response body or a log payload, the test covering
    // that path fails instead of the secret shipping.
    expect(() => JSON.stringify(sourceCredentialForTest())).toThrow(TypeError);
  });

  it("is nominal: a look-alike is not one, and fails closed at the runtime boundary", () => {
    const lookAlike = { kind: "apiKey", connectionId: "c-1", secret: "hunter2", expiresAt: undefined };

    expect(isSourceCredential(lookAlike)).toBe(false);
    expect(() => requireSourceCredential(lookAlike)).toThrow(SourceCredentialError);
    // The honest limit, same as `vault-scope.test.ts` writes for a forged scope: the *cast*
    // compiles, and `requireSourceCredential` is what stops it running.
    expect(() => revealSourceSecret(lookAlike as never)).toThrow(SourceCredentialError);
  });

  it("refuses to be minted around an empty secret", () => {
    expect(() =>
      mintSourceCredentialFromStore({ kind: "apiKey", connectionId: "c-1", secret: "", expiresAt: undefined }),
    ).toThrow(SourceCredentialError);
  });
});
