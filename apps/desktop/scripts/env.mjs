import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Build and release configuration is read from a `.env` file rather than passed on the command line,
 * so certificate serials, key identifiers and key paths do not end up in shell history, in
 * a screenshot, or in a command someone pastes into a chat window.
 *
 * A real environment variable still wins over the file — that is Node's own precedence for
 * `--env-file`, and it is what makes a deliberate one-off override work:
 *
 *     MOAT8_SIGN_IDENTITY="<other team>" pnpm release:macos:sign
 */

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Absolute path of the `.env` this run reads, whether or not it exists. */
export function envFilePath() {
  return process.env["MOAT8_ENV_FILE"] ?? path.join(appDir, ".env");
}

/**
 * Load `.env` into `process.env`. Returns the file used, or `null` when there is none —
 * absence is not an error, because the unsigned build paths need no configuration at all.
 */
export function loadEnv() {
  const file = envFilePath();
  if (!fs.existsSync(file)) return null;
  process.loadEnvFile(file);
  return file;
}

/** Server defaults compiled into the desktop app; never read from its runtime environment. */
export function desktopServerConfig(flavorBaseUrl, env = process.env) {
  const defaultBaseUrl = env["MOAT8_DEFAULT_SERVER_URL"]?.trim() || flavorBaseUrl;
  if (!URL.canParse(defaultBaseUrl)) {
    throw new Error("MOAT8_DEFAULT_SERVER_URL must be an absolute HTTP or HTTPS URL.");
  }
  const url = new URL(defaultBaseUrl);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("MOAT8_DEFAULT_SERVER_URL must use HTTP or HTTPS without credentials, a query or a fragment.");
  }
  const configurable = env["MOAT8_SERVER_CONFIGURABLE"]?.trim() || "true";
  if (!["true", "false"].includes(configurable)) {
    throw new Error("MOAT8_SERVER_CONFIGURABLE must be true or false.");
  }
  return { defaultBaseUrl: url.toString().replace(/\/+$/, ""), serverConfigurable: configurable === "true" };
}
