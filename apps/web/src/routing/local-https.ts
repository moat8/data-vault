/**
 * **HTTPS for the dev server, opted into by two variables**.
 *
 * Fathom refuses a `localhost` redirect URI and demands HTTPS, so a local consent needs a
 * real-looking name. Only scheme and host change — the port stays
 * Vite's, because the redirect URI registered on Fathom's local-testing app names it. The setup a
 * developer does by hand (hosts-file line, mkcert, `PUBLIC_ORIGIN`) is in `apps/api/README.md`,
 * *Local HTTPS*.
 *
 * Without the variables nothing changes: plain HTTP on Vite's default `localhost`, exactly as
 * before. `vite preview` — what the browser suite loads — is never given any of this.
 *
 * It lives under `src/` for the type checker, not for the bundle: `vite.config.ts` is outside every
 * project, and nothing the SPA imports reaches this file. That is also why the filesystem is a
 * parameter — this project is `types: []`, so nothing here may name `node:fs`.
 */

/** The name the dev server answers on over HTTPS. `/etc/hosts` maps it to `127.0.0.1`. */
const LOCAL_HTTPS_HOST = "local.moat8.test";

/** A path to the PEM certificate for {@link LOCAL_HTTPS_HOST} (mkcert's `-cert-file`). */
export const DEV_HTTPS_CERT_VAR = "MOAT8_DEV_HTTPS_CERT";
/** A path to its PEM private key (mkcert's `-key-file`). */
export const DEV_HTTPS_KEY_VAR = "MOAT8_DEV_HTTPS_KEY";

/** Reads a text file whole. `vite.config.ts` passes `readFileSync(path, "utf8")`. */
export type ReadFile = (path: string) => string;

/** The slice of Vite's `server` options this decides. Spread into `server` by `vite.config.ts`. */
export interface DevServerOptions {
  readonly allowedHosts: string[];
  readonly https?: { readonly cert: string; readonly key: string };
  readonly host?: string;
  readonly strictPort?: boolean;
}

/**
 * The dev server's HTTPS, host and port options, out of the environment.
 *
 * - **Neither variable** (a blank one counts as unset): no `https`, no `host`, no `strictPort` —
 *   Vite's own defaults, as before.
 * - **Both**: `https` with the two files' contents; `host: "127.0.0.1"`, the address the hosts-file
 *   line gives the name (Vite's default `localhost` may bind `::1` alone, which that line never
 *   reaches); `strictPort`, because a server that slid to `5174` would answer on an origin neither
 *   `PUBLIC_ORIGIN` nor Fathom's redirect URI names, and the consent would fail far from the cause.
 * - **One without the other** throws. A developer who set one meant HTTPS; serving HTTP instead
 *   would surface as a redirect mismatch at the provider rather than here.
 *
 * `allowedHosts` carries {@link LOCAL_HTTPS_HOST} either way. Over HTTP, Vite answers `403` to a
 * `Host` it does not know; over HTTPS it skips that check, but the HMR WebSocket still refuses an
 * unlisted host, so without the entry the page loads and never reloads. `localhost` and IP
 * addresses are allowed without being listed.
 */
export function devServerOptions(
  env: Readonly<Record<string, string | undefined>>,
  readFile: ReadFile,
): DevServerOptions {
  const allowedHosts = [LOCAL_HTTPS_HOST];
  const certPath = nonBlank(env[DEV_HTTPS_CERT_VAR]);
  const keyPath = nonBlank(env[DEV_HTTPS_KEY_VAR]);

  if (certPath === undefined && keyPath === undefined) {
    return { allowedHosts };
  }
  if (certPath === undefined || keyPath === undefined) {
    const [set, missing] =
      certPath === undefined ? [DEV_HTTPS_KEY_VAR, DEV_HTTPS_CERT_VAR] : [DEV_HTTPS_CERT_VAR, DEV_HTTPS_KEY_VAR];
    throw new Error(`${set} is set and ${missing} is not: local HTTPS needs both, or neither for plain HTTP`);
  }

  return {
    allowedHosts,
    https: { cert: read(DEV_HTTPS_CERT_VAR, certPath, readFile), key: read(DEV_HTTPS_KEY_VAR, keyPath, readFile) },
    host: "127.0.0.1",
    strictPort: true,
  };
}

function nonBlank(value: string | undefined): string | undefined {
  return value === undefined || value.trim() === "" ? undefined : value;
}

function read(variable: string, path: string, readFile: ReadFile): string {
  try {
    return readFile(path);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`${variable} points at ${path}, which cannot be read: ${reason}`);
  }
}
