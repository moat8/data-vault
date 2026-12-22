import type { z } from "zod";
import type { VaultFile } from "../../src/modules/export/vault-file.js";
import type { Entity } from "../../src/modules/ingestion/entity.js";
import type { RequestBudgetDeclarations } from "../../src/modules/ingestion/request-budget.js";
import type { SourcePlugin } from "../../src/modules/ingestion/source-plugin.js";
import type { FetchHttpTransport, HttpRequest } from "../../src/modules/ingestion/transport.js";
import type { VendoredRaw } from "../../src/modules/ingestion/vendored/vendored-normalizer.js";

/**
 * **The three overrides every vendored Source's integration file makes** [airweave-connectors issues
 * 34, 36, 39] — folded here at four copies (`jira-read`, `notion-read`, `jira`, `notion`).
 *
 * 1. {@link toLoopback}: the fork's URLs are hard-coded to the provider's host, so the transport, not
 *    the plugin, is pointed at the fake. The allowlist, the budget and the signing still see the real
 *    host. It is a class factory because `vi.mock` is per file: each file's factory calls it.
 * 2. {@link underTest}: the plugin registered a second time under a test key, with the fake's OAuth
 *    endpoints where a test needs them (renewal and the code exchange POST with global `fetch`, which
 *    the swap in 1 does not reach), and every file its Normalizer made kept in `normalized`.
 * 3. {@link unpaced}: a hundred times the provider's refill, on the real lane key, so a shared Redis
 *    bucket does not make each read wait.
 */

/** The real host's requests (or every host `realHost` accepts) go to `target.host` (loopback, plain HTTP) while it is set. */
export function toLoopback(
  base: typeof FetchHttpTransport,
  realHost: string | ((host: string) => boolean),
  target: { readonly host: string },
): typeof FetchHttpTransport {
  const isReal = typeof realHost === "string" ? (host: string) => host === realHost : realHost;
  return class ToTheFake extends base {
    readonly originalOrigin: string | undefined;
    constructor(options: ConstructorParameters<typeof FetchHttpTransport>[0]) {
      const redirectedOrigin = options.allowedOrigin !== undefined && target.host !== "" && isReal(new URL(options.allowedOrigin).host);
      super({ ...options,
        allowedOrigin: redirectedOrigin ? `http://${target.host}` : options.allowedOrigin,
        allowedHosts: [...options.allowedHosts, ...(target.host === "" ? [] : [target.host])],
        admitsAddress: (address) => address === new URL(`http://${target.host || "127.0.0.1"}`).hostname || (options.admitsAddress?.(address) ?? false),
      });
      this.originalOrigin = options.allowedOrigin;
    }
    override send(request: HttpRequest, hooks?: Parameters<FetchHttpTransport["send"]>[1]) {
      const url = new URL(request.url);
      if (target.host === "" || !isReal(url.host) || (this.originalOrigin !== undefined && url.origin !== this.originalOrigin)) return super.send(request, hooks);
      url.protocol = "http:";
      url.host = target.host;
      return super.send({ ...request, url: url.toString() }, hooks);
    }
  };
}

function unpaced(budget: RequestBudgetDeclarations): RequestBudgetDeclarations {
  return Object.fromEntries(
    Object.entries(budget).map(([key, declaration]) => [key, { ...declaration, refillPerMinute: declaration.refillPerMinute * 100 }]),
  );
}

export function underTest<TSchema extends z.ZodType, TRaw = VendoredRaw>(
  real: SourcePlugin<TSchema, TRaw>,
  options: {
    readonly sourceType: string;
    readonly normalized: Map<string, VaultFile>;
    readonly endpoints?: { readonly authorizationEndpoint?: string; readonly tokenEndpoint?: string };
  },
): SourcePlugin {
  return {
    ...real,
    sourceType: options.sourceType,
    instructions: undefined,
    authKind: { ...real.authKind, ...options.endpoints },
    budget: unpaced(real.budget),
    normalizer: (entity: Entity<TRaw>) => {
      const files = real.normalizer(entity);
      for (const file of files) options.normalized.set(file.segments.join("/"), file);
      return files;
    },
  } as SourcePlugin;
}
