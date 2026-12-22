import fsp from "node:fs/promises";
import path from "node:path";
import { MAX_INSTRUCTIONS_BODY_BYTES, instructionsSnapshotSchema } from "@moat8/contract";
import type { VaultBackend } from "../backend/port.js";
import { AccountAccessSuspendedError, FatalBackendError } from "../errors.js";
import type { EventSink } from "../runtime.js";
import type { InstructionsSnapshot, LocalVault } from "../types.js";
import { maskWithin } from "./mask-path.js";
import { writeFileAtomic } from "./atomic.js";
import { loadState } from "./state.js";
import { stateDir } from "./paths.js";

const MAX_OWNED_PATHS = 4096;

export function guidePath(value: string): boolean {
  if (value === "AGENTS.md" || value === "CLAUDE.md") return true;
  const match = /^([a-z][a-z0-9_-]{0,119})\/(AGENTS|CLAUDE)\.md$/.exec(value);
  return !!match && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(match[1]!);
}

function canonical(value: string): string {
  return value.replaceAll("\\", "/").split("/")
    .map((segment) => segment.replace(/[ .]+$/, "")).join("/").normalize("NFC").toLowerCase();
}

function validateSnapshot(raw: unknown): InstructionsSnapshot {
  const snapshot = instructionsSnapshotSchema.parse(raw);
  const targets = new Set<string>();
  for (const file of snapshot.files) {
    if (!guidePath(file.path) || targets.has(canonical(file.path))) throw new Error("unsafe or duplicate instruction path");
    targets.add(canonical(file.path));
  }
  if (!targets.has("agents.md") || !targets.has("claude.md")) throw new Error("incomplete root instructions");
  for (const file of snapshot.files) {
    const sibling = file.path.endsWith("AGENTS.md")
      ? file.path.replace(/AGENTS\.md$/, "CLAUDE.md")
      : file.path.replace(/CLAUDE\.md$/, "AGENTS.md");
    if (!targets.has(canonical(sibling))) throw new Error("incomplete Source instructions");
  }
  return snapshot;
}

/** Refuse symlinks at every existing component, including targets and private cache files. */
export async function checkContained(root: string, relative: string): Promise<void> {
  let current = root;
  for (const segment of ["", ...relative.split(/[/\\]/)]) {
    current = path.join(current, segment);
    try {
      if ((await fsp.lstat(current)).isSymbolicLink()) throw new Error("instruction path crosses a symlink");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

async function readJson(file: string): Promise<unknown> {
  if ((await fsp.stat(file)).size > MAX_INSTRUCTIONS_BODY_BYTES) throw new Error("instruction cache is too large");
  return JSON.parse(await fsp.readFile(file, "utf8")) as unknown;
}

/** Called under the existing Local Vault operation lock; guide failures never stop provider Sync. */
export async function reconcileInstructions(
  backend: VaultBackend,
  vault: LocalVault,
  version: string | undefined,
  emit: EventSink,
  signal?: AbortSignal,
): Promise<void> {
  if (version === undefined || !backend.fetchInstructions) return;
  try {
    signal?.throwIfAborted();
    const cachePath = path.join(stateDir(vault.path), "instructions.json");
    const ownedPath = path.join(stateDir(vault.path), "instructions-owned.json");
    await checkContained(vault.path, ".moat8/instructions.json");
    await checkContained(vault.path, ".moat8/instructions-owned.json");
    let owned: string[] | undefined;
    try {
      const raw = await readJson(ownedPath);
      if (Array.isArray(raw) && raw.length <= MAX_OWNED_PATHS && raw.every((value: unknown) => typeof value === "string" && guidePath(value))) {
        owned = raw as string[];
      }
    } catch {}
    let snapshot: InstructionsSnapshot | undefined;
    try { snapshot = validateSnapshot(await readJson(cachePath)); } catch {}
    owned ??= snapshot?.files.map((file) => file.path) ?? [];
    const cachedVersion = snapshot?.version;
    if (snapshot?.version !== version) snapshot = validateSnapshot(await backend.fetchInstructions({ signal }));
    signal?.throwIfAborted();
    const providers = new Set(Object.keys((await loadState(vault.path)).files).map(canonical));
    const next = snapshot.files.map((file) => file.path);
    if (next.some((value) => providers.has(canonical(value)))) throw new Error("instruction path collides with a provider file");
    const retained = [...new Set([...owned, ...next])];
    if (retained.length > MAX_OWNED_PATHS) throw new Error("too many owned instruction paths");
    for (const file of snapshot.files) await checkContained(vault.path, file.path);
    signal?.throwIfAborted();
    // Journal ownership before the first write so partial application can be retried safely.
    await writeIfChanged(ownedPath, JSON.stringify(retained));
    for (const file of snapshot.files) {
      signal?.throwIfAborted();
      await checkContained(vault.path, file.path);
      await writeIfChanged(path.join(vault.path, file.path), file.content);
    }
    signal?.throwIfAborted();
    // A snapshot read from the cache is already what the cache holds.
    if (cachedVersion !== version) await writeFileAtomic(cachePath, JSON.stringify(snapshot));
    for (const stale of owned.filter((value) => !next.includes(value))) {
      signal?.throwIfAborted();
      if (providers.has(canonical(stale))) continue;
      await checkContained(vault.path, stale);
      await fsp.rm(path.join(vault.path, stale), { force: true });
    }
    await writeIfChanged(ownedPath, JSON.stringify(next));
  } catch (error) {
    if (error instanceof FatalBackendError || error instanceof AccountAccessSuspendedError || signal?.aborted) throw error;
    emit({ type: "instructions:failed", message: maskWithin(error instanceof Error ? error.message : String(error), vault.path) });
  }
}

/**
 * Keep the journal's ordering, without replacing identical content on every idle check.
 * A target that cannot be read is replaced, as an unconditional write would have done.
 */
async function writeIfChanged(target: string, content: string): Promise<void> {
  const existing = await fsp.stat(target).catch(() => null);
  if (existing?.size === Buffer.byteLength(content, "utf8")
    && await fsp.readFile(target, "utf8").catch(() => null) === content) return;
  await writeFileAtomic(target, content);
}
