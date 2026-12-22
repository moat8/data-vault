import { spawn, type ChildProcess } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { build } from "esbuild";
import { expect, it } from "vitest";
import { readClaim } from "@moat8/client-core";

it("serializes intersecting claims across processes, including a parent paused before creation", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "moat8-claim-race-"));
  const parent = path.join(await fsp.realpath(root), "vault");
  const ready = path.join(root, "ready");
  const release = path.join(root, "release");
  const file = path.join(root, "claim.cjs");
  const children: ChildProcess[] = [];
  const exists = async (file: string) => fsp.stat(file).then(() => true, () => false);
  const until = async (check: () => Promise<boolean>) => {
    const deadline = Date.now() + 5000;
    while (!await check()) {
      if (Date.now() >= deadline) throw new Error("Claim worker did not reach its boundary");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  try {
    await build({ stdin: { resolveDir: process.cwd(), loader: "ts", contents: `
      import fs from "node:fs";
      import { claimLocalVault } from "./packages/client-core/src/vault/claim.ts";
      const [folder, pause] = process.argv.slice(2);
      const mkdir = fs.mkdirSync.bind(fs);
      let held = false;
      fs.mkdirSync = (target, ...args) => {
        if (pause && !held && String(target) === folder) {
          held = true;
          fs.writeFileSync(${JSON.stringify(ready)}, "ready");
          while (!fs.existsSync(${JSON.stringify(release)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        }
        return mkdir(target, ...args);
      };
      try { claimLocalVault(folder, { vaultId: "vault", installId: pause ? "parent-install" : "child-install", clientKind: "cli" }); }
      catch (error) { console.error(error.message); process.exitCode = 1; }
    ` }, outfile: file, bundle: true, platform: "node", format: "cjs", logLevel: "silent" });
    const launch = (...args: string[]) => {
      const child = spawn(process.execPath, [file, ...args]);
      children.push(child);
      let output = "";
      child.stderr.on("data", data => { output += data; });
      const done = new Promise<number | null>(resolve => child.once("close", resolve));
      return { done, output: () => output };
    };
    const first = launch(parent, "pause");
    await until(() => exists(ready));
    const second = launch(path.join(parent, "child"));
    await new Promise(resolve => setTimeout(resolve, 50));
    await fsp.writeFile(release, "release");
    expect(await first.done, first.output()).toBe(0);
    expect(await second.done, second.output()).toBe(1);
    expect(second.output()).toMatch(/inside|nested/);
    expect(readClaim(parent)?.ownerInstallId).toBe("parent-install");
    expect(readClaim(path.join(parent, "child"))).toBeNull();
  } finally {
    await fsp.writeFile(release, "release");
    for (const child of children) if (child.exitCode === null && child.signalCode === null) {
      const closed = new Promise(resolve => child.once("close", resolve));
      child.kill("SIGKILL");
      await closed;
    }
    await fsp.rm(root, { recursive: true, force: true });
  }
});
