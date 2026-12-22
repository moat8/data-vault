import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * ⚠⚠ **The webhook reaches Telegram only through the one gate-check function — as a red build**.
 *
 * Receiving is not reading: the webhook stores what Telegram pushed and answers, and the one
 * exception the owner ruled for is the owner-gate pair — `getChatMember`, and on proof `leaveChat` — made
 * after the store committed, for a group that needs a first verdict. That exception lives in exactly one
 * place, `connections/telegram-gate-check.ts`. So:
 *
 * 1. **Nothing else on the webhook's path** — its controller, its service, and the Telegram modules the
 *    service reads and decides a delivery with (the update reader, pairing, the admission decisions, the
 *    documents) — imports the runtime, the transport, a session, the Credential, the Bot API client, the
 *    gate's calls or the plugin that carries them, or calls `fetch`.
 * 2. **The service calls the gate check once**, from one place.
 * 3. **The gate check calls Telegram only for `getChatMember` and `leaveChat`**, through the plugin's own
 *    group calls, and never the Bot API client directly.
 * 4. **Who may open a route session, and who may ask for the gate's calls**, is a closed list.
 *
 * Comments are stripped before any grep: this codebase's prose names the very things forbidden.
 */

const SRC = fileURLToPath(new URL("../src", import.meta.url));
const GATE_CHECK = "modules/connections/telegram-gate-check.ts";
const GROUP_LEAVE = "modules/connections/telegram-group-leave.ts";
const SERVICE = "modules/connections/telegram-webhook.service.ts";
const CONTROLLER = "modules/connections/telegram-webhook.controller.ts";
const TELEGRAM_DIR = "modules/ingestion/sources/telegram/";

function withoutComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

function filesUnderSrc(): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts")) found.push(relative(SRC, full).replaceAll("\\", "/"));
    }
  };
  walk(SRC);
  return found.sort();
}

const textOf = (path: string): string => withoutComments(readFileSync(join(SRC, path), "utf8"));

/** Every relative module a file imports or re-exports — type-only imports included — as paths under `src/`. */
function importsOf(path: string): string[] {
  const found: string[] = [];
  for (const match of textOf(path).matchAll(/^(?:import|export)\b[^;]*?\bfrom\s+"(\.{1,2}\/[^"]+)";/gm)) {
    const specifier = match[1];
    if (specifier === undefined) continue;
    const target = resolve(dirname(join(SRC, path)), specifier.replace(/\.js$/, ".ts"));
    if (existsSync(target)) found.push(relative(SRC, target).replaceAll("\\", "/"));
  }
  return found;
}

/** The Connections modules the webhook writes a delivery through: the store's door and its repository. */
const STORE = ["modules/connections/received-content.store.ts", "modules/connections/telegram-store.repository.ts"];

/**
 * **The webhook's path**: the controller, the service, the store it writes a delivery through, and —
 * followed through their imports while they stay in Telegram's own directory or among those files — every
 * module a delivery is read, decided and stored with. The gate check is where the path is allowed to reach
 * Telegram, so it is not on it.
 */
function webhookPath(): string[] {
  const path = new Set<string>();
  const queue = [CONTROLLER, SERVICE, ...STORE];
  while (queue.length > 0) {
    const file = queue.pop();
    if (file === undefined || path.has(file) || file === GATE_CHECK) continue;
    path.add(file);
    for (const imported of importsOf(file)) {
      if (imported.startsWith(TELEGRAM_DIR) || STORE.includes(imported)) queue.push(imported);
    }
  }
  return [...path].sort();
}

/** What reaching a provider takes: a session, a transport, a Credential, the Bot API — or the gate's calls. */
const REACHES_TELEGRAM = [
  "modules/ingestion/source-runtime.ts",
  "modules/ingestion/source-session.ts",
  "modules/ingestion/transport.ts",
  "modules/ingestion/budgeted-transport.ts",
  "modules/ingestion/credential-authorizer.ts",
  "modules/connections/credential-store.ts",
  `${TELEGRAM_DIR}telegram-api.ts`,
  `${TELEGRAM_DIR}membership.ts`,
  `${TELEGRAM_DIR}telegram.ts`,
];

describe("the Telegram webhook reaches Telegram only through the gate check", () => {
  it("finds the webhook's path, and it holds the update reader and the admission decisions", () => {
    // A guard on the guard: if the walk found nothing, every assertion below would pass on an empty list.
    expect(webhookPath()).toEqual(
      expect.arrayContaining([
        CONTROLLER,
        SERVICE,
        ...STORE,
        `${TELEGRAM_DIR}update.ts`,
        `${TELEGRAM_DIR}admission.ts`,
        `${TELEGRAM_DIR}pairing.ts`,
      ]),
    );
  });

  it("imports nothing that reaches a provider, and calls no fetch, anywhere on the webhook's path", () => {
    const offenders = webhookPath().flatMap((file) => [
      ...importsOf(file)
        .filter((imported) => REACHES_TELEGRAM.includes(imported))
        .map((imported) => `${file} imports ${imported}`),
      ...(/\bfetch\s*\(/.test(textOf(file)) ? [`${file} calls fetch`] : []),
    ]);
    expect(offenders).toEqual([]);
  });

  it("calls the gate check from one place, once per delivery, after the store's transaction", () => {
    const importers = filesUnderSrc().filter((file) => importsOf(file).includes(GATE_CHECK));
    expect(importers.sort()).toEqual(["modules/connections/receive.module.ts", SERVICE]);
    expect(textOf(SERVICE).match(/#gateCheck\.check\(/g) ?? []).toHaveLength(1);
  });

  it("lets the gate check call Telegram for getChatMember and leaveChat only, through the plugin's group calls", () => {
    // The code, without its import statements — whose module names (`source-session.js`) are not uses.
    const gate = textOf(GATE_CHECK).replace(/^import\b[^;]*;/gm, "");
    const called = new Set([...gate.matchAll(/\bcalls\.(\w+)\(/g)].map((match) => match[1]));
    expect([...called].sort()).toEqual(["getChatMember", "leaveChat"]);
    // Nothing else of the plugin's that could reach Telegram — its provider account, its delivery, its
    // Extractor: only how it signs, how it names a failure, and its `experimental` mark (a boolean the
    // `source_needs_reconnect` event carries).
    const pluginMembers = new Set([...gate.matchAll(/\bplugin\.(\w+)/g)].map((match) => match[1]));
    expect([...pluginMembers].sort()).toEqual(["authKind", "errorClassifier", "experimental"]);
    // And the session is only handed to the two calls — never used for a request of its own.
    expect(gate.match(/\bsession\.\w+/g) ?? []).toEqual([]);
    // An identified budget carries providerAccount metadata; invoking a provider-account probe
    // still reaches Telegram and is forbidden here (pluginMembers above also forbids its slot).
    expect(gate.match(/\bcallBotApi\b|\bproviderAccount\s*\(|\bpushDeliveryOf\b|\.register\(|\.unregister\(/g) ?? []).toEqual([]);
    expect(importsOf(GATE_CHECK)).not.toContain(`${TELEGRAM_DIR}telegram-api.ts`);
    expect(importsOf(GATE_CHECK)).not.toContain("modules/ingestion/transport.ts");
    expect(/\bfetch\s*\(/.test(gate)).toBe(false);
  });

  it("keeps the gate's calls and the route-session door to a closed list of callers", () => {
    const callersOf = (pattern: RegExp, besides: string): string[] =>
      filesUnderSrc().filter((file) => file !== besides && pattern.test(textOf(file)));

    // The Owner's *Leave* on the group list is the one other caller: a person's click, not
    // the webhook's path — `webhookPath()` above never reaches it.
    expect(callersOf(/\btelegramGroupCallsOf\s*\(/, `${TELEGRAM_DIR}telegram.ts`)).toEqual([GATE_CHECK, GROUP_LEAVE]);
    expect(callersOf(/\.openSession\s*\(/, "modules/ingestion/source-runtime.ts")).toEqual([
      "modules/connections/connect.service.ts",
      "modules/connections/provider-account-probe.ts",
      GATE_CHECK,
      GROUP_LEAVE,
    ]);
  });
});
