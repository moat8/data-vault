import { z } from "zod";
import type { Entity } from "../../src/modules/ingestion/entity.js";
import { type Step, resumable } from "../../src/modules/ingestion/resumable.js";
import type { SourceOutcome } from "../../src/modules/ingestion/source-outcome.js";
import type { ProviderAccount, SourcePlugin } from "../../src/modules/ingestion/source-plugin.js";
import type { SourceSession } from "../../src/modules/ingestion/source-session.js";
import { HttpResponseError, ResponseTooLarge } from "../../src/modules/ingestion/transport.js";
import type { FakeSourceProvider } from "./fake-source-provider.js";
import { normalizeToOneFile, type TestRaw } from "./source-plugin.js";

/**
 * **A Source connected by pasting a credential, pointed at `fake-source-provider.ts`** — the sibling
 * of `oauth-source-plugin.ts`, and what `integration/connect-path.test.ts` registers so the second
 * creation path has something real to connect.
 *
 * Two slots are the whole point of this file and neither is a stub:
 *
 * - **`authKind: apiKey`**, which is what `connectVia` reads to answer `pasted_token` — so the
 *   routing refusal (`wrong_connect_path`) is exercised against a *declaration* rather than against
 *   a flag a test set.
 * - **`providerAccount`**, which calls the provider **through the `SourceSession` the runtime built**
 *   and answers a pair. It is the only plugin in the suite whose `credentialOwner` is not `null`.
 *
 * ⚠ **The classifier is what turns a probe failure into a refusal**, and it is deliberately shaped
 * like a real one: the route asks *what kind of failure was this* and only the plugin knows. A
 * classifier that answered `fatal` for everything would make `token_rejected` and
 * `token_missing_scopes` unreachable, which is exactly the property being tested.
 */

export const PASTED_TOKEN_SOURCE_TYPE = "pasted-token-test-source";

/** A second one, so a Vault can hold two pasted-token Connections at once. */
export const PASTED_TOKEN_SIBLING_SOURCE_TYPE = "pasted-token-test-source-sibling";

export const pastedTokenConfigSchema = z.object({
  /** One ordinary field, so *"the config is parsed before the probe"* has something to refuse. */
  months: z.number().int().min(1).max(120).default(3),
});

function classifyProviderErrors(error: unknown): SourceOutcome {
  if (error instanceof HttpResponseError) {
    const status = error.response.status;
    // *This credential is not accepted* — the provider looked and said no.
    if (status === 401) {
      return { kind: "credentialStale", reason: "the provider did not accept this credential" };
    }
    // *This credential is real and does not reach far enough.* The names are the provider's, which
    // is why they are read off its body here and never known by the route.
    if (status === 403) {
      const missing = error.response.json<{ missing?: readonly string[] }>().missing ?? [];
      return { kind: "forbidden", reason: `the install did not grant ${missing.join(", ")}` };
    }
    // *We do not know.* The credential may well be fine, which is the whole reason this answers a
    // `503` rather than a refusal.
    if (status >= 500) return { kind: "retry", reason: `the provider answered ${status}` };
  }
  if (error instanceof ResponseTooLarge) return { kind: "unretrievable", reason: error.message, code: "too_large" };
  return { kind: "fatal", reason: error instanceof Error ? error.message : String(error) };
}

export function aPastedTokenSourcePlugin(
  provider: FakeSourceProvider,
  overrides: Partial<SourcePlugin<typeof pastedTokenConfigSchema, TestRaw>> = {},
): SourcePlugin<typeof pastedTokenConfigSchema, TestRaw> {
  const base: SourcePlugin<typeof pastedTokenConfigSchema, TestRaw> = {
    sourceType: PASTED_TOKEN_SOURCE_TYPE,
    display: {
      name: "A pasted-credential source",
      blurb: "Stands in for a Source whose credential is a string the person already holds.",
      // No `accountNameless`: a body with a `typed_name` is refused `name_not_allowed` and a body
      // without one connects — Slack's shape. The Source that asks is its own plugin below, because
      // one that asks also refuses a body that does not answer.
    },
    // ⚠ The declaration the whole path hangs off: `connectVia` maps `apiKey` to `pasted_token`, and
    // nothing else in this file says which route serves it [`ingestion/auth-kind.ts`].
    authKind: { kind: "apiKey", header: "authorization", scheme: "Bearer", apiHosts: [provider.host] },
    configSchema: pastedTokenConfigSchema,
    extractor: {
      enumerate: () =>
        resumable(
          // eslint-disable-next-line require-yield
          (async function* (): AsyncGenerator<Step<Entity<TestRaw>>, void> {
            // The read path is not what this plugin is for; the connect path is.
          })(),
        ),
    },
    normalizer: normalizeToOneFile,
    enumeration: { kind: "alwaysFull" },
    prepare: "wholeConnection",
    errorClassifier: classifyProviderErrors,
    budget: {
      [provider.host]: { quota: "fake-provider", capacity: 1000, refillPerMinute: 4000, costPerCall: 1 },
    },
    /**
     * ⚠ **A pair, and the second half is what makes this plugin worth having**. The
     * account is a workspace-shaped id that several people can hold credentials for; the owner is the
     * one whose credential this is. Where those two can differ, a colleague's credential answers the
     * *same* account and a *different* owner, and accepting it would change what is visible
     * underneath an existing archive.
     */
    providerAccount: async (session: SourceSession): Promise<ProviderAccount> => {
      const response = await session.http().send({ method: "GET", url: `${provider.url}/whoami` });
      const body = response.json<{ account: string; owner: string | null; name: string | null }>();
      return { account: body.account, credentialOwner: body.owner, accountName: body.name };
    },
    selection: null,
    minReadInterval: { floorMs: 0, passMultiple: 0 },
    longReads: false,
    experimental: false,
  };
  return { ...base, ...overrides } as SourcePlugin<typeof pastedTokenConfigSchema, TestRaw>;
}

/** The sibling, so a test can have two pasted-token Connections live in one Vault. */
export function aSiblingPastedTokenSourcePlugin(
  provider: FakeSourceProvider,
): SourcePlugin<typeof pastedTokenConfigSchema, TestRaw> {
  return aPastedTokenSourcePlugin(provider, { sourceType: PASTED_TOKEN_SIBLING_SOURCE_TYPE });
}

/** A third, and the one slot that differs is `display.repairable`. */
export const PASTED_TOKEN_UNREPAIRABLE_SOURCE_TYPE = "pasted-token-test-source-unrepairable";

/**
 * **A pasted-credential Source that declares it cannot be repaired**.
 *
 * Connecting it is unchanged — the declaration gates the *repair* alone — so a test can create one
 * the ordinary way and then be refused at `POST …/:id/token`, before the provider is asked anything.
 * It is a test plugin rather than tl;dv for the reason every plugin in this folder is one: the claim
 * is about the display slot, and any Source declaring `false` is refused alike.
 */
export function anUnrepairablePastedTokenSourcePlugin(
  provider: FakeSourceProvider,
): SourcePlugin<typeof pastedTokenConfigSchema, TestRaw> {
  return aPastedTokenSourcePlugin(provider, {
    sourceType: PASTED_TOKEN_UNREPAIRABLE_SOURCE_TYPE,
    display: {
      name: "A source whose key cannot be replaced",
      blurb: "Stands in for a Source whose stored account is a fingerprint of its own key.",
      repairable: false,
    },
  });
}

/** A fourth, and the one slot that differs is `display.accountNameless`. */
export const PASTED_TOKEN_NAMELESS_SOURCE_TYPE = "pasted-token-test-source-nameless";

/**
 * **A pasted-credential Source that asks the person for a name** — tl;dv's shape, minus the rest of
 * tl;dv. The fake provider may or may not name an account per token, which is what lets
 * `connect-path.test.ts` exercise `typed_name` as the last candidate behind the provider's own name,
 * and a body with no name at all is refused `name_required` before the provider is asked.
 */
export function aNamelessPastedTokenSourcePlugin(
  provider: FakeSourceProvider,
): SourcePlugin<typeof pastedTokenConfigSchema, TestRaw> {
  return aPastedTokenSourcePlugin(provider, {
    sourceType: PASTED_TOKEN_NAMELESS_SOURCE_TYPE,
    display: {
      name: "A source that asks for a name",
      blurb: "Stands in for a Source whose provider can name no account.",
      accountNameless: true,
    },
  });
}
