import fsp from "node:fs/promises";
import path from "node:path";
import { type SecretStore, writeFileAtomic } from "@moat8/client-core";

/**
 * The CLI's `SecretStore`: a 0600 JSON file of `tokenRef → Device token`.
 *
 * There is no OS keychain to lean on for a headless CLI (a keychain prompt in a CI job or
 * over SSH is worse than useless), so this is the same protection the old CLI's config had
 * — file permissions — with the secret separated from everything that is not secret.
 */
export function createFileSecretStore(file: string): SecretStore {
  return {
    async get(ref: string): Promise<string | null> {
      const secrets = await readAll(file);
      return secrets[ref] ?? null;
    },
    async set(ref: string, secret: string): Promise<void> {
      const secrets = await readAll(file);
      secrets[ref] = secret;
      await write(file, secrets);
    },
    async delete(ref: string): Promise<void> {
      const secrets = await readAll(file);
      if (!(ref in secrets)) return;
      delete secrets[ref];
      await write(file, secrets);
    },
  };
}

/** A stable, non-secret handle for a Vault's token. */
export function tokenRefFor(vaultId: string, label: string): string {
  return `${label}:${vaultId}`;
}

async function readAll(file: string): Promise<Record<string, string>> {
  try {
    const parsed: unknown = JSON.parse(await fsp.readFile(file, "utf8"));
    if (!parsed || typeof parsed !== "object") return {};
    const entries = Object.entries(parsed as Record<string, unknown>).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    );
    return Object.fromEntries(entries);
  } catch {
    return {};
  }
}

async function write(file: string, secrets: Record<string, string>): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await writeFileAtomic(file, `${JSON.stringify(secrets, null, 2)}\n`, { mode: 0o600 });
}
