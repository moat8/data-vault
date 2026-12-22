import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import lockfile from "proper-lockfile";
import { z } from "zod";
import { LocalVaultClaimError } from "../errors.js";
import type { ClientKind } from "../types.js";
import { writeFileAtomicSync } from "./atomic.js";
import { LOCK_FILE, OWNER_FILE, STATE_DIR, ownerPath, resolveLocalPath, stateDir } from "./paths.js";

/**
 * Ownership of a Local Vault folder.
 *
 * Two installs of the client keep independent state and do not know about each other. The
 * one thing they can genuinely share is a folder on disk, so that is where they
 * coordinate: a folder belongs to exactly one (install, Vault) pair, recorded in
 * `.moat8/owner.json`, for its whole life.
 *
 * There is deliberately **no takeover path** — no `--adopt`, no `--force`. A Local Vault is
 * a materialization of server state, so re-homing is: delete the folder, re-init, resync.
 * An ownership-transfer protocol would be more machinery and more ways to lose data than
 * the operation it replaces.
 */

export interface OwnershipClaim {
  vaultId: string;
  ownerInstallId: string;
  clientKind: ClientKind;
  createdAt: string;
}

const claimSchema = z.object({
  vaultId: z.string().min(1),
  ownerInstallId: z.string().min(1),
  clientKind: z.enum(["cli", "desktop"]).catch("cli"),
  createdAt: z.string().catch(""),
});

/** Files an otherwise-empty folder may contain without counting as "in use". */
const IGNORABLE_ENTRIES = new Set([".DS_Store", "Thumbs.db", ".localized", STATE_DIR]);

export interface ClaimInput {
  vaultId: string;
  installId: string;
  clientKind: ClientKind;
  /** Injectable for tests. */
  now?: () => Date;
  /** New enrollment checks nesting even when reusing a retained own claim. */
  enrollment?: boolean;
}

/**
 * Claim `localPath` as this install's Local Vault for `vaultId`, creating the folder if
 * needed.
 *
 * - empty folder / no `.moat8/` → the claim is written and we proceed;
 * - same install **and** same Vault → idempotent resume;
 * - anything else → `LocalVaultClaimError`.
 */
export function claimLocalVault(localPath: string, input: ClaimInput): OwnershipClaim {
  return checked(localPath, () => {
    const actual = resolveLocalPath(localPath);
    const existing = readClaimChecked(actual);
    if (existing) {
      if (existing.ownerInstallId !== input.installId || existing.vaultId !== input.vaultId) {
        throw new LocalVaultClaimError(localPath, describeConflict(existing, input));
      }
      if (input.enrollment) assertClaimable(actual, input);
      return existing;
    }
    const claim = createClaim(actual, input);
    // A concurrent same-owner creator may have won the gate. Validate reuse outside the short lock.
    if (input.enrollment) assertClaimable(actual, input);
    return claim;
  });
}

/** A read-only preflight; final creation repeats it while claim writers are excluded. */
export function assertClaimable(localPath: string, input: { installId: string }): void {
  checked(localPath, () => {
    const actual = resolveLocalPath(localPath);
    const existing = readClaimChecked(actual);
    if (existing && existing.ownerInstallId !== input.installId) {
      throw new LocalVaultClaimError(localPath, describeConflict(existing, { ...input, vaultId: existing.vaultId }));
    }
    assertNoAncestor(actual);
    if (existing) assertNoDescendant(actual);
    else assertEmpty(actual);
  });
}

function createClaim(localPath: string, input: ClaimInput): OwnershipClaim {
  const release = lockClaims();
  try {
    const existing = readClaimChecked(localPath);
    if (existing) {
      if (existing.ownerInstallId !== input.installId || existing.vaultId !== input.vaultId) {
        throw new LocalVaultClaimError(localPath, describeConflict(existing, input));
      }
      return existing;
    }
    assertNoAncestor(localPath);
    assertEmpty(localPath);
    const claim: OwnershipClaim = { vaultId: input.vaultId, ownerInstallId: input.installId,
      clientKind: input.clientKind, createdAt: (input.now?.() ?? new Date()).toISOString() };
    fs.mkdirSync(localPath, { recursive: true });
    writeFileAtomicSync(ownerPath(localPath), `${JSON.stringify(claim, null, 2)}\n`);
    return claim;
  } finally { release(); }
}

/** One transient metadata gate across installs; it holds no registry or credentials. */
function lockClaims(): () => void {
  const file = path.join(process.platform === "win32" ? os.tmpdir() : "/tmp", "moat8-local-vault-claims");
  try { fs.writeFileSync(file, "", { flag: "wx", mode: 0o666 }); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  if (!fs.lstatSync(file).isFile()) throw new Error("Claim coordination marker is not a regular file");
  const until = Date.now() + 5000;
  for (;;) {
    try { return lockfile.lockSync(file, { realpath: false, retries: 0, stale: 30_000 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ELOCKED" || Date.now() >= until) throw error;
      // Claim creation stays synchronous for its callers; only short metadata commits hold this gate.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}

function assertNoAncestor(localPath: string): void {
  for (let parent = path.dirname(localPath);;) {
    if (readClaimChecked(parent)) throw new LocalVaultClaimError(localPath, `This folder is inside the Local Vault at "${parent}". Nested Vaults are not allowed.`);
    const next = path.dirname(parent);
    if (next === parent) return;
    parent = next;
  }
}

function assertEmpty(localPath: string): void {
  // Any ordinary child root also makes this unclaimed parent nonempty; do not scan user trees.
  if (hasUnrelatedContent(localPath)) throw new LocalVaultClaimError(localPath,
    "this folder already has files or another Local Vault inside — choose an empty folder");
  let directory: fs.Dir;
  try { directory = fs.opendirSync(stateDir(localPath)); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  try {
    for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
      if (entry.name === LOCK_FILE && entry.isFile()) continue;
      if (entry.name === `${LOCK_FILE}.lock` && entry.isDirectory()) {
        const lock = fs.opendirSync(path.join(stateDir(localPath), entry.name));
        try { if (!lock.readSync()) continue; } finally { lock.closeSync(); }
      }
      throw new LocalVaultClaimError(localPath, "Cannot verify an unclaimed folder with existing private data; choose an empty folder");
    }
  } finally { directory.closeSync(); }
}

function assertNoDescendant(folder: string, root = folder): void {
  let directory: fs.Dir;
  try { directory = fs.opendirSync(folder); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  try {
    for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
      if (!entry.isDirectory()) continue;
      const child = path.join(folder, entry.name);
      if (readClaimChecked(child)) throw new LocalVaultClaimError(root, `This folder contains a nested Local Vault at "${child}". Choose a separate folder.`);
      assertNoDescendant(child, root);
    }
  } finally { directory.closeSync(); }
}

/** Status can display an unknown marker; admission must never overwrite one it cannot verify. */
export function readClaim(localPath: string): OwnershipClaim | null {
  try { return readClaimChecked(localPath); } catch { return null; }
}

function readClaimChecked(localPath: string): OwnershipClaim | null {
  try {
    for (const marker of [stateDir(localPath), ownerPath(localPath)]) {
      if (fs.lstatSync(marker).isSymbolicLink()) throw new Error("Local Vault private ownership crosses a symlink");
    }
    const parsed = claimSchema.safeParse(JSON.parse(fs.readFileSync(ownerPath(localPath), "utf8")) as unknown);
    if (!parsed.success) throw new Error("Invalid Local Vault ownership claim");
    return parsed.data;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function checked<T>(localPath: string, operation: () => T): T {
  try { return operation(); } catch (error) {
    if (error instanceof LocalVaultClaimError) throw error;
    throw new LocalVaultClaimError(localPath, `Cannot verify Local Vault ownership: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** True when this exact install already owns this folder for this Vault. */
export function ownsLocalVault(localPath: string, input: { vaultId: string; installId: string }): boolean {
  const claim = readClaim(localPath);
  return Boolean(claim && claim.vaultId === input.vaultId && claim.ownerInstallId === input.installId);
}

function describeConflict(existing: OwnershipClaim, input: { installId: string; vaultId: string }): string {
  if (existing.ownerInstallId !== input.installId) {
    return (
      `already a Local Vault owned by another ${existing.clientKind} install ` +
      `(vault ${existing.vaultId}). There is no takeover — delete the folder and sync again to re-home it.`
    );
  }
  return (
    `already a Local Vault for a different vault (${existing.vaultId}, not ${input.vaultId}). ` +
    "Two Vaults must never share a folder — pick another folder."
  );
}

function hasUnrelatedContent(localPath: string): boolean {
  let directory: fs.Dir;
  try { directory = fs.opendirSync(localPath); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  try {
    for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
      if (entry.name === STATE_DIR && entry.isDirectory()) continue;
      if (IGNORABLE_ENTRIES.has(entry.name) && entry.isFile()) continue;
      return true;
    }
    return false;
  } finally { directory.closeSync(); }
}

export { OWNER_FILE };
