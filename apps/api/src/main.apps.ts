import "reflect-metadata";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import { loadAppConfig } from "./platform/config/load-config.js";
import { createDatabaseHandle } from "./platform/db/database.js";
import { ApplicationRegistrationError, ApplicationsRepository } from "./modules/platform/unscoped/applications.repository.js";
import { ProviderStore } from "./modules/platform/unscoped/provider-store.js";
import { AesGcmCredentialCipher } from "./modules/connections/credential-cipher.js";

type ApplicationResult = Awaited<ReturnType<ApplicationsRepository["create" | "list" | "show" | "disable" | "listCallbacks"]>>;

const commands = {
  create: ["name"], list: [], show: ["client"], rename: ["client", "name"],
  "rotate-secret": ["client"], disable: ["client"],
  "callbacks add": ["client", "url"], "callbacks list": ["client"], "callbacks remove": ["client", "url"],
} as const;
const usage = `apps create --name NAME
apps list
apps show --client UUID
apps rename --client UUID --name NAME
apps rotate-secret --client UUID
apps disable --client UUID
apps callbacks add --client UUID --url HTTPS_URL
apps callbacks list --client UUID
apps callbacks remove --client UUID --url HTTPS_URL
Output is human-readable by default. Add --json to any operation for JSON output.`;

function formatCallbacks(callbacks: readonly string[]): string {
  return `Callback URLs:\n${callbacks.length ? callbacks.map(url => `  ${url}`).join("\n") : "  (none)"}`;
}

function formatApplication(app: Awaited<ReturnType<ApplicationsRepository["show"]>>): string {
  // Quote names so stored control characters cannot alter terminal output.
  return [
    `Name: ${JSON.stringify(app.name)}`,
    `Client ID: ${app.client_id}`,
    `Status: ${app.disabled_at ? `Disabled (${app.disabled_at.toISOString()})` : "Active"}`,
    `Created: ${app.created_at.toISOString()}`,
    `Updated: ${app.updated_at.toISOString()}`,
    formatCallbacks(app.callbacks),
  ].join("\n");
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  if (argv.length === 1 && argv[0] === "--help") { console.log(usage); return; }
  let operation: keyof typeof commands;
  let values: {name?: string; client?: string; url?: string; json?: boolean};
  try {
    const parsed = parseArgs({args: argv, strict: true, allowPositionals: true, tokens: true,
      options: {name: {type: "string"}, client: {type: "string"}, url: {type: "string"}, json: {type: "boolean"}}});
    const selected = parsed.positionals.join(" ");
    if (!Object.hasOwn(commands, selected) || parsed.positionals.length !== (selected.startsWith("callbacks ") ? 2 : 1)) throw new Error("Invalid command");
    operation = selected as keyof typeof commands;
    const flags: string[] = parsed.tokens.filter(t => t.kind === "option").map(t => t.name);
    const required: readonly string[] = commands[operation];
    if (new Set(flags).size !== flags.length || flags.length !== required.length + (parsed.values.json ? 1 : 0) || required.some(flag => !flags.includes(flag))) throw new Error("Invalid flags");
    values = parsed.values;
  } catch {
    console.error("apps: invalid command or flags; use --help");
    process.exitCode = 2; return;
  }
  const config = loadAppConfig();
  if (!config.databaseUrl) throw new Error("DATABASE_URL is required");
  const handle = createDatabaseHandle({connectionString: config.databaseUrl, maxConnections: 1});
  try {
    const result = await handle.db.transaction<ApplicationResult>(async tx => {
      const apps = new ApplicationsRepository(tx);
      switch (operation) {
        case "create": return apps.create(values.name!);
        case "list": return apps.list();
        case "show": return apps.show(values.client!);
        case "rename": return apps.rename(values.client!, values.name!);
        case "rotate-secret": return apps.rotateSecret(values.client!);
        case "disable": return apps.disable(values.client!);
        case "callbacks list": return apps.listCallbacks(values.client!);
        case "callbacks add": return apps.addCallback(values.client!, values.url!);
        case "callbacks remove": {
          const result = await apps.removeCallback(values.client!, values.url!);
          await new ProviderStore(() => tx, new AesGcmCredentialCipher(() => config.credentialEncryptionKey)).cancelCallback(values.client!, values.url!);
          return result;
        }
      }
    });
    // Global denial commits first, so failed cleanup stays denied and the command can be retried.
    if (operation === "disable") await new ProviderStore(() => handle.db, new AesGcmCredentialCipher(() => config.credentialEncryptionKey)).revokeApplication(values.client!);
    if (values.json) console.log(JSON.stringify(result));
    else if ("apps" in result) console.log(result.apps.length ? result.apps.map(formatApplication).join("\n\n") : "No applications registered.");
    else if ("client_secret" in result) console.log([
      operation === "create" ? "Application created." : "Application secret rotated.",
      `Client ID: ${result.client_id}`,
      `Client secret: ${result.client_secret}`,
      "Save this secret now; it will not be shown again.",
    ].join("\n"));
    else if ("disabled" in result) console.log(`Application disabled.\nClient ID: ${result.client_id}\nAll application access and application devices have been revoked. This cannot be undone.`);
    else if ("name" in result) console.log(formatApplication(result));
    else console.log(`Client ID: ${result.client_id}\n${formatCallbacks(result.callbacks)}`);
  } catch (error) {
    if (error instanceof z.ZodError) {
      console.error("apps: invalid name, client UUID or callback URL; use --help"); process.exitCode = 2;
    } else if (error instanceof ApplicationRegistrationError) {
      console.error(`apps: ${error.message}`); process.exitCode = 1;
    } else throw error;
  } finally { await handle.close(); }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch(() => {
  console.error("apps: operation failed; no credential was logged"); process.exitCode = 1;
});
