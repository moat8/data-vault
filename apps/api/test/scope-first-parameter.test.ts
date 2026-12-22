import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * **The inventory, as a test**. Its sibling — every registered
 * route resolves a principal — lands with L1's first authenticated route; the hook for it is the
 * same idea applied to the route table, and it is deliberately not stubbed here.
 *
 * This walks the source rather than the runtime because the property is about **signatures**, and
 * TypeScript erases those. A reflective test over `Function.length` could only count parameters;
 * this one can say *which type* the first one is, which is the actual invariant.
 *
 * What it enforces, file by file, over every `*.repository.ts` under `src/`:
 *
 * 1. Outside `unscoped/`, the first parameter of every public method is `VaultScope`, and it is
 *    not optional.
 * 2. Nowhere — scoped or not — is there a parameter named `vaultId`. That is the shape the rule
 *    exists to forbid: a tenant travelling as an ordinary argument that a caller can get wrong,
 *    forget, or take from a request body.
 * 3. `unscoped/` holds no scoped methods. A repository that takes a scope belongs outside the
 *    exception, where the convention applies by default.
 */

const SRC_ROOT = fileURLToPath(new URL("../src", import.meta.url));

function repositoryFiles(): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".repository.ts")) found.push(full);
    }
  };
  walk(SRC_ROOT);
  return found.sort();
}

function relativePath(file: string): string {
  return relative(SRC_ROOT, file).replaceAll("\\", "/");
}

interface Method {
  readonly file: string;
  readonly className: string;
  readonly name: string;
  readonly parameters: readonly ts.ParameterDeclaration[];
}

function isPublic(member: ts.MethodDeclaration): boolean {
  if (ts.isPrivateIdentifier(member.name)) return false;
  return !(ts.getModifiers(member) ?? []).some(
    (modifier) =>
      modifier.kind === ts.SyntaxKind.PrivateKeyword || modifier.kind === ts.SyntaxKind.ProtectedKeyword,
  );
}

/** Every public method of every exported class in the file. Constructors are not methods here. */
function publicMethodsOf(file: string): Method[] {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.ES2022, true);
  const methods: Method[] = [];

  for (const statement of source.statements) {
    if (!ts.isClassDeclaration(statement)) continue;
    const exported = (ts.getModifiers(statement) ?? []).some(
      (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
    );
    if (!exported) continue;

    for (const member of statement.members) {
      if (!ts.isMethodDeclaration(member) || !isPublic(member)) continue;
      methods.push({
        file: relativePath(file),
        className: statement.name?.text ?? "(anonymous)",
        name: member.name.getText(source),
        parameters: member.parameters,
      });
    }
  }

  return methods;
}

function typeNameOf(parameter: ts.ParameterDeclaration): string {
  return parameter.type?.getText() ?? "(untyped)";
}

const REPOSITORY_FILES = repositoryFiles();
const IS_UNSCOPED = (file: string): boolean => file.includes("/unscoped/");

describe("no exported repository method takes anything but a scope first", () => {
  it("finds the repositories it is asserting over", () => {
    // A scan that silently matched nothing would pass every assertion below. It must not — and
    // the two known files are named so a rename cannot quietly empty the inventory either.
    expect(REPOSITORY_FILES.map(relativePath)).toEqual(
      expect.arrayContaining([
        "modules/identity/unscoped/accounts.repository.ts",
        "platform/db/scope/scope-probe.repository.ts",
      ]),
    );
  });

  it("requires VaultScope as the first parameter of every scoped repository method", () => {
    const violations: string[] = [];

    for (const file of REPOSITORY_FILES.filter((candidate) => !IS_UNSCOPED(relativePath(candidate)))) {
      for (const method of publicMethodsOf(file)) {
        const first = method.parameters[0];
        const where = `${method.file}: ${method.className}.${method.name}`;
        if (!first) {
          violations.push(`${where} takes no parameters — a scoped repository method takes a VaultScope first`);
          continue;
        }
        if (typeNameOf(first) !== "VaultScope") {
          violations.push(`${where} takes ${first.name.getText()}: ${typeNameOf(first)} first, not a VaultScope`);
        }
        if (first.questionToken ?? first.initializer) {
          violations.push(`${where} makes its scope optional — there is no unscoped call`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("lets no repository take a vaultId as an ordinary argument", () => {
    const violations: string[] = [];

    for (const file of REPOSITORY_FILES) {
      for (const method of publicMethodsOf(file)) {
        for (const parameter of method.parameters) {
          const name = parameter.name.getText();
          if (name === "vaultId" || name === "vault_id") {
            violations.push(
              `${method.file}: ${method.className}.${method.name} takes ${name} as a parameter — ` +
                "the tenant travels as a VaultScope or not at all",
            );
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("keeps scoped methods out of the unscoped/ namespace", () => {
    const violations: string[] = [];

    for (const file of REPOSITORY_FILES.filter((candidate) => IS_UNSCOPED(relativePath(candidate)))) {
      for (const method of publicMethodsOf(file)) {
        if (method.parameters.some((parameter) => typeNameOf(parameter) === "VaultScope")) {
          violations.push(
            `${method.file}: ${method.className}.${method.name} takes a VaultScope but lives under ` +
              "unscoped/ — move it out, the exception is for repositories that have no tenant",
          );
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("keeps the tenant-free exception visible in the import path", () => {
    // `accounts` has no vault_id — it is the root of the tenant, not a member of one — so its
    // repository is the exception the spec allows, and the path is where that is declared.
    // (L1's `sessions` joins this list for the same reason; the assertion is that the exception
    // is spelled in the path, not that the list stays one item long.)
    expect(REPOSITORY_FILES.map(relativePath).filter(IS_UNSCOPED)).toContain(
      "modules/identity/unscoped/accounts.repository.ts",
    );
  });
});
