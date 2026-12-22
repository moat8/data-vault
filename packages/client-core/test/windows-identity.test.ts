import { syncOnce } from "../src/sync/sync-once.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import path from "node:path";
import { FakeBackend } from "@moat8/client-core";
import { listVaultFiles, makeTempVault, readVaultFile } from "./support/harness.js";

// The port must use the original core, not add a Windows-specific filename/identity scheme.
describe.skipIf(process.platform !== "win32")("Windows preserves existing Source paths", () => {
  let vault: Awaited<ReturnType<typeof makeTempVault>>;
  beforeEach(async () => { vault = await makeTempVault(); });
  afterEach(async () => { await vault.cleanup(); });

  it("keeps provider IDs, compatible names and download paths unchanged", async () => {
    const files = {
      "notion/Notion 1__workspace-id/page/Note__page-id.md": "notion",
      "jira/Jira 1__account-id/project/Issue__issue-id.md": "jira",
      "metabase/analytics.example.com/questions/Examples/Revenue__40.csv": "region,total\nEU,10",
      "docs/Отчёт.md": "report",
    };
    const backend = new FakeBackend(files);
    expect((await syncOnce(backend, vault)).downloaded).toBe(4);
    expect(backend.downloadedPaths.toSorted()).toEqual(Object.keys(files).toSorted());
    expect(await listVaultFiles(vault)).toEqual(Object.keys(files).map((remote) => remote.split("/").join(path.sep)).sort());
    for (const [remote, bytes] of Object.entries(files)) expect(await readVaultFile(vault, remote)).toBe(bytes);
    expect((await syncOnce(backend, vault)).skipped).toBe(4);
  });
});
