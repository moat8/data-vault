import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * **`ssh2` is imported by its default export, everywhere under `src/`**.
 *
 * `ssh2` is CommonJS, and Node's ESM loader finds only the names its lexer can see: `Client` is one,
 * `utils` and `Server` are not. `import { utils } from "ssh2"` passes typecheck and every vitest run
 * (vite's interop fills it in) and then fails the **boot** of `node dist/main.api.js` with *does not
 * provide an export named 'utils'*. So the one form that
 * works under both is the default import, and a named *value* import is refused here.
 */

const SRC = fileURLToPath(new URL("../src", import.meta.url));

function sourceFiles(): { readonly path: string; readonly text: string }[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts")) found.push(full);
    }
  };
  walk(SRC);
  return found.sort().map((file) => ({ path: relative(SRC, file).replaceAll("\\", "/"), text: readFileSync(file, "utf8") }));
}

describe("ssh2 under Node's ESM loader", () => {
  it("is imported by its default export: no file under src/ imports a named value from it", () => {
    // A type-only name is erased and loads nothing; anything else inside the braces is a value.
    const importsAValue = (text: string): boolean =>
      [...text.matchAll(/^import\s+(?!type\b)[^;{]*\{([^}]*)\}[^;]*from\s+"ssh2";/gm)].some((match) =>
        (match[1] ?? "")
          .split(",")
          .map((name) => name.trim())
          .some((name) => name !== "" && !name.startsWith("type ")),
      );
    const named = sourceFiles()
      .filter((file) => importsAValue(file.text))
      .map((file) => file.path);

    expect(named).toEqual([]);
  });

  it("does provide utils and Client on the default export, as the files use them", async () => {
    const loaded = (await import("ssh2")).default;

    expect(typeof loaded.utils.parseKey).toBe("function");
    expect(typeof loaded.Client).toBe("function");
  });
});
