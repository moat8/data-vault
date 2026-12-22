import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { DEVICE_API_BASE_PATH } from "@moat8/contract";

/**
 * **What a browser test is allowed to know about the system it is driving**.
 *
 * The whole of it: an origin, three sets of cookies, and the names of two things on screen. The
 * process that put the system up is `apps/api/test/support/browser-host.ts`, and **nothing here
 * imports it** — it writes this file, these tests parse it, and everything else between the two is
 * HTTP. That boundary is what keeps `apps/web`'s type graph free of `apps/api`'s test project,
 * which is `noEmit` and therefore cannot be a project reference at all.
 *
 * The handoff is **parsed**, not cast, for the same reason `api/request.ts` parses every response:
 * a harness that changed shape should fail here with a sentence, not three assertions later with
 * `undefined`.
 */

const accountSchema = z.object({
  email: z.string().min(1),
  session: z.string().min(1),
  csrf: z.string().min(1),
});

const handoffSchema = z.object({
  origin: z.url(),
  cookies: z.object({ session: z.string().min(1), csrf: z.string().min(1) }),
  accounts: z.object({
    walk: accountSchema,
    stepUp: accountSchema,
    consent: accountSchema,
    consentOther: accountSchema,
    storage: accountSchema,
    connect: accountSchema,
    onboarding: accountSchema,
    onboardingOther: accountSchema,
  }),
  // No id: the Sources screen never renders one, so a browser test has no business
  // knowing it either.
  seededConnection: z.object({ sourceName: z.string().min(1), accountLabel: z.string().min(1) }),
  walkFactoryDeviceName: z.string().min(1),
  platformApplication: z.object({ clientId: z.uuid(), clientSecret: z.string().min(1), name: z.string().min(1), redirectUri: z.url() }),
});

export type Handoff = z.infer<typeof handoffSchema>;
export type HandoffAccount = z.infer<typeof accountSchema>;

const HERE = dirname(fileURLToPath(import.meta.url));
/** The repository root, five levels up from `apps/web/test/browser/`. */
export const REPO_ROOT = resolve(HERE, "..", "..", "..", "..");

/**
 * Where the host writes what it built. A fixed path rather than a temp one so a failed run leaves
 * something to read; `global-setup.ts` deletes it before every run, so a stale file can never be
 * mistaken for a live host.
 */
export const HANDOFF_PATH = join(HERE, ".harness", "handoff.json");

/** The host process, as `node --import tsx` would run it. */
export const BROWSER_HOST_ENTRY = join(REPO_ROOT, "apps", "api", "test", "support", "browser-host.ts");

export const WEB_DIST = join(REPO_ROOT, "apps", "web", "dist");

export async function readHandoff(): Promise<Handoff> {
  return handoffSchema.parse(JSON.parse(await readFile(HANDOFF_PATH, "utf8")));
}

/** The two cookies a browser signed in to this app carries, in Playwright's shape. */
export function cookiesFor(handoff: Handoff, account: HandoffAccount) {
  const { hostname } = new URL(handoff.origin);
  return [
    { name: handoff.cookies.session, value: account.session, domain: hostname, path: "/" },
    { name: handoff.cookies.csrf, value: account.csrf, domain: hostname, path: "/" },
  ];
}

/* ── The Device half of the walk ─────────────────────────────────────────────────────────────── */

/**
 * ⚠ **A hand-rolled Device, standing in for `apps/cli`**.
 *
 * The reason it was *originally* written this way is gone. `apps/cli` could not reach `apps/api` at
 * all then — its only adapter spoke the prototype's routes (`POST /v1/devices/redeem`,
 * `/v1/vaults/{id}/…`) and answered `404` against this server. That adapter has since been replaced
 * by `Moat8V1Backend` and then deleted outright, so the shipped CLI speaks exactly these
 * routes today. What keeps the stand-in is now only cost: driving the built binary as a subprocess
 * means a build step and a config directory inside a browser walk that otherwise needs neither.
 *
 * It is as faithful as a stand-in gets: it goes through **the browser's origin**, so the router, the
 * proxy and the api's `@Public()` redeem all run for real; it carries the `x-moat8-client-version`
 * header every Device sends; and it follows with a real authenticated `POST /api/device/pulse`,
 * which is the request that moves `last_seen_at`. Both paths are built from `packages/contract`'s
 * `DEVICE_API_BASE_PATH` rather than spelled, so the Device surface moving again is a compile-time
 * fact here rather than a `404` somebody has to read. Rejected then and still rejected: letting the
 * harness's router rewrite paths, which would turn a real drift into a green test.
 *
 * What it does **not** prove, stated rather than hidden: `client-core`'s own redeem parsing, the CLI
 * writing its config and token files at 0600, and its first sync landing bytes on disk. Those live
 * in `apps/cli/test/cli.test.ts` against a stub server, and — for the real engine against a real
 * server — in `apps/api/test/integration/device-sync.test.ts`.
 */

/** `apps/api/src/platform/http/client-version.guard.ts`. Not in `packages/contract`, so it is spelled. */
const CLIENT_VERSION_HEADER = "x-moat8-client-version";

export interface EnrolledDevice {
  readonly accessToken: string;
  readonly vaultId: string;
}

/** Redeems a Setup code the way the Device API means it to be — unauthenticated, over the router. */
export async function redeemAsDevice(origin: string, code: string, deviceName: string): Promise<EnrolledDevice> {
  const response = await fetch(`${origin}${DEVICE_API_BASE_PATH}/redeem`, {
    method: "POST",
    headers: { "content-type": "application/json", [CLIENT_VERSION_HEADER]: "9.9.9" },
    body: JSON.stringify({ code, device_name: deviceName }),
  });
  if (response.status !== 200) {
    throw new Error(`redeem answered ${response.status}: ${await response.text()}`);
  }
  const body = (await response.json()) as { access_token: string; vault_id: string };
  return { accessToken: body.access_token, vaultId: body.vault_id };
}

/**
 * One pulse, as the enrolled Device. This is the request that makes `last_seen_at` move:
 * `DeviceTokenAuthenticator` stamps it on a successful bearer authentication, and redeem — which is
 * `@Public()` — never touches it.
 */
export async function pulseAsDevice(origin: string, device: EnrolledDevice): Promise<void> {
  const response = await fetch(`${origin}${DEVICE_API_BASE_PATH}/pulse`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${device.accessToken}`,
      [CLIENT_VERSION_HEADER]: "9.9.9",
    },
    body: JSON.stringify({ manifest_version: null }),
  });
  if (response.status !== 200) {
    throw new Error(`pulse answered ${response.status}: ${await response.text()}`);
  }
}
