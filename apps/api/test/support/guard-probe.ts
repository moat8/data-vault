import "reflect-metadata";
import type { Server } from "node:http";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { GuardProbeModule } from "../../src/platform/http/guard-probe.js";
import { configureWireContract } from "../../src/platform/http/wire-http.js";
import { HARNESS_BIND_HOST } from "./ephemeral-server.js";

/**
 * Boots `GuardProbeModule` [`src/platform/http/guard-probe.ts`] on an OS-assigned port with the
 * same global pipes, interceptor and filter `main.api.ts` installs, so a rejection here has the
 * same status and the same envelope it would have in production.
 */

export const PROBE_ORIGIN = "https://vault.test";
export const PROBE_SESSION_SECRET = "guard-probe-session-secret-long-enough";

const ENV_KEYS = ["NODE_ENV", "SESSION_SECRET", "PUBLIC_ORIGIN", "DATABASE_URL", "SESSION_COOKIE_NAME"] as const;

export interface ProbeApi {
  readonly baseUrl: string;
  close(): Promise<void>;
}

export async function bootGuardProbe(): Promise<ProbeApi> {
  const saved: Record<string, string | undefined> = {};
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  process.env.NODE_ENV = "development";
  process.env.SESSION_SECRET = PROBE_SESSION_SECRET;
  process.env.PUBLIC_ORIGIN = PROBE_ORIGIN;

  const app = await NestFactory.create<NestExpressApplication>(GuardProbeModule, { logger: false, abortOnError: false });
  configureWireContract(app, "api");
  // `127.0.0.1` and not `listen(0)`, for the reason `ephemeral-server.ts` sets out: a port bound on
  // the unspecified address can be held by a loopback listener in another process at the same time,
  // and that listener is the one every request to `127.0.0.1` reaches.
  await app.listen(0, HARNESS_BIND_HOST);
  const address = (app.getHttpServer() as Server).address();
  if (address === null || typeof address === "string") throw new Error("the guard probe did not bind a TCP port");

  return {
    baseUrl: `http://${HARNESS_BIND_HOST}:${address.port}`,
    close: async () => {
      await app.close();
      for (const key of ENV_KEYS) {
        const value = saved[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    },
  };
}

/** The cookie value of a `Set-Cookie` header with this name, or `undefined`. */
export function cookieValue(setCookies: readonly string[], name: string): string | undefined {
  for (const header of setCookies) {
    const [pair] = header.split(";");
    if (!pair) continue;
    const separator = pair.indexOf("=");
    if (pair.slice(0, separator).trim() !== name) continue;
    const value = pair.slice(separator + 1).trim();
    if (value !== "") return value;
  }
  return undefined;
}

/** The full `Set-Cookie` header for a name — attributes included, which is what the tests assert. */
export function setCookieHeader(setCookies: readonly string[], name: string): string | undefined {
  return setCookies.find((header) => header.startsWith(`${name}=`));
}
