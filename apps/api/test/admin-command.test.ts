import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("../bin/admin", import.meta.url));
const directory = mkdtempSync(join(tmpdir(), "moat8-admin-"));
// Capture the real shell's argument boundaries without starting any administrative operation.
writeFileSync(join(directory, "node"), '#!/bin/sh\nprintf "%s\\000" "$@"\nexit "${ADMIN_TEST_EXIT:-0}"\n', { mode: 0o755 });
afterAll(() => rmSync(directory, { recursive: true, force: true }));

function run(args: string[], exit = "0") {
  return spawnSync("/bin/sh", [script, ...args], {
    cwd: directory,
    env: { ...process.env, PATH: directory, ADMIN_TEST_EXIT: exit },
    encoding: "utf8",
  });
}

describe("container admin command", () => {
  it.each(["apps", "billing-ops", "revive", "seed", "migrate", "assistant-db-role", "slack-archive-adopt", "ibkr-check", "openapi"])(
    "dispatches %s from any working directory and preserves arguments and exit status",
    command => {
      const args = ["list", "--name", "Name with spaces; $(false)", "", "--json"];
      const result = run([command, ...args], "17");
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(17);
      expect(result.stdout.split("\0")).toEqual([`/app/apps/api/dist/main.${command}.js`, ...args, ""]);
      expect(result.stderr).toBe("");
    },
  );

  it.each([[], ["--help"], ["-h"]])("shows help without starting node: %j", (...args) => {
    const result = run(args);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Usage: admin COMMAND [ARGS...]");
    expect(result.stderr).toBe("");
  });

  it.each(["unknown", "../main.api", "api", "admin", "worker", "cron", "--version"])("rejects unsupported command %s", command => {
    const result = run([command]);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Usage: admin COMMAND [ARGS...]");
  });
});
