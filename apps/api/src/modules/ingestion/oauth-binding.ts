import type { OauthClientPair } from "../connections/oauth-clients.js";
import type { TokenResponseFields } from "./source-plugin.js";
import { type AuthKind, bindsHttpOrigin, originHostSuffixOf, suppliesOrigin } from "./auth-kind.js";
import { connectionHttpOrigin, InvalidConnectionHttpOrigin } from "./connection-http-origin.js";

export type OAuthAuthKind = Extract<AuthKind, { kind: "oauth2-refresh" | "oauth2-access-only" }>;
export interface OAuthBinding {
  readonly version: 1;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly apiOrigin: string;
  readonly tokenEndpointClientAuth: "body" | "basic";
  readonly scopeSeparator: " " | ",";
  readonly region?: string;
  readonly environment?: string;
}

export class InvalidOAuthBinding extends Error {
  constructor() { super("the OAuth destination binding is invalid"); this.name = "InvalidOAuthBinding"; }
}

/** Hosted provider grammars add restrictions to the existing native origin parser. */
export function declaredConnectionOrigin(authKind: AuthKind, value: unknown, admits: (address: string) => boolean = () => false): string {
  const origin = connectionHttpOrigin(value, admits, originHostSuffixOf(authKind));
  const url = new URL(origin);
  if ("originHostPattern" in authKind && authKind.originHostPattern && !admits(url.hostname)) {
    if (url.port || !new RegExp(`^(?:${authKind.originHostPattern})$`).test(url.hostname)) throw new InvalidConnectionHttpOrigin();
  }
  // Newly hosted declarations do not normalize an ambiguous/case-folded/trailing-dot hostname.
  if (originHostSuffixOf(authKind) || ("originHostPattern" in authKind && authKind.originHostPattern)) {
    const raw = String(value);
    const authority = raw.match(/^https?:\/\/([^/]+)/)?.[1];
    if (!authority || authority !== url.host || (!admits(url.hostname) && url.port)) throw new InvalidConnectionHttpOrigin();
  }
  return origin;
}

export function captureOAuthBinding(authKind: OAuthAuthKind, input: {
  readonly origin?: string;
  readonly config: Record<string, unknown>;
  readonly admits?: (address: string) => boolean;
}): OAuthBinding | undefined {
  if (!bindsHttpOrigin(authKind)) return undefined;
  if (authKind.oauthClient.from !== "connection" || (suppliesOrigin(authKind) && authKind.regionOrigins)) throw new InvalidOAuthBinding();
  let authorizationEndpoint: string;
  let tokenEndpoint: string;
  let apiOrigin: string;
  let region: string | undefined;
  let environment: string | undefined;
  if (suppliesOrigin(authKind)) {
    apiOrigin = declaredConnectionOrigin(authKind, input.origin, input.admits);
    const endpoint = (path: string): string => {
      if (!path.startsWith("/") || path.startsWith("//")) throw new InvalidOAuthBinding();
      const url = new URL(path, apiOrigin);
      if (url.origin !== apiOrigin || url.search || url.hash || url.username || url.password) throw new InvalidOAuthBinding();
      return url.href;
    };
    authorizationEndpoint = endpoint(authKind.authorizationEndpoint);
    tokenEndpoint = endpoint(authKind.tokenEndpoint);
  } else {
    if (input.origin !== undefined) throw new InvalidOAuthBinding();
    region = text(input.config.region, 64);
    environment = text(input.config.environment, 64);
    const row = Object.hasOwn(authKind.regionOrigins!, region) ? authKind.regionOrigins![region] : undefined;
    if (!row || !Object.hasOwn(row.apiOrigins, environment)) throw new InvalidOAuthBinding();
    authorizationEndpoint = row.authorizationEndpoint;
    tokenEndpoint = row.tokenEndpoint;
    apiOrigin = row.apiOrigins[environment]!;
  }
  return parseOAuthBinding({ version: 1, authorizationEndpoint, tokenEndpoint, apiOrigin,
    tokenEndpointClientAuth: authKind.tokenEndpointClientAuth ?? "body", scopeSeparator: authKind.scopeSeparator ?? " ",
    ...(region ? { region, environment } : {}) });
}

const text = (value: unknown, max: number): string => {
  if (typeof value !== "string" || !value || value.length > max || /[\u0000-\u0020\u007f]/.test(value)) throw new InvalidOAuthBinding();
  return value;
};

/** Strict versioned document, copied field by field; URLs never become error text. */
export function parseOAuthBinding(value: unknown): OAuthBinding {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new InvalidOAuthBinding();
  const one = value as Record<string, unknown>;
  const fields = ["version", "authorizationEndpoint", "tokenEndpoint", "apiOrigin", "tokenEndpointClientAuth", "scopeSeparator", "region", "environment"];
  if (Object.keys(one).some((field) => !fields.includes(field)) || one.version !== 1 ||
      !["body", "basic"].includes(String(one.tokenEndpointClientAuth)) || ![" ", ","].includes(String(one.scopeSeparator))) throw new InvalidOAuthBinding();
  const endpoint = (value: unknown): string => {
    const raw = text(value, 2048);
    let url: URL;
    try { url = new URL(raw); } catch { throw new InvalidOAuthBinding(); }
    // An operator-allowed loopback fixture can be HTTP; validation against the declaration is mandatory below.
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.href !== raw) throw new InvalidOAuthBinding();
    return raw;
  };
  const apiOrigin = text(one.apiOrigin, 2048);
  if (new URL(endpoint(`${apiOrigin}/`)).origin !== apiOrigin) throw new InvalidOAuthBinding();
  if ((one.region === undefined) !== (one.environment === undefined)) throw new InvalidOAuthBinding();
  return { version: 1, authorizationEndpoint: endpoint(one.authorizationEndpoint), tokenEndpoint: endpoint(one.tokenEndpoint), apiOrigin,
    tokenEndpointClientAuth: one.tokenEndpointClientAuth as "body" | "basic", scopeSeparator: one.scopeSeparator as " " | ",",
    ...(one.region === undefined ? {} : { region: text(one.region, 64), environment: text(one.environment, 64) }) };
}

/** Revalidate sealed destinations against trusted declarations, never mutable Connection config. */
export function validateOAuthBinding(authKind: OAuthAuthKind, value: unknown, admits?: (address: string) => boolean): OAuthBinding | undefined {
  if (!bindsHttpOrigin(authKind)) {
    if (value !== undefined) throw new InvalidOAuthBinding();
    return undefined;
  }
  const binding = parseOAuthBinding(value);
  const expected = captureOAuthBinding(authKind, { origin: suppliesOrigin(authKind) ? binding.apiOrigin : undefined,
    config: { region: binding.region, environment: binding.environment }, admits });
  if (!expected || expected.apiOrigin !== binding.apiOrigin || expected.authorizationEndpoint !== binding.authorizationEndpoint ||
      expected.tokenEndpoint !== binding.tokenEndpoint || expected.region !== binding.region || expected.environment !== binding.environment) throw new InvalidOAuthBinding();
  return binding;
}

export function parseOAuthClientEnvelope(value: string): { readonly client: OauthClientPair; readonly binding?: OAuthBinding } {
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { throw new InvalidOAuthBinding(); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new InvalidOAuthBinding();
  const one = parsed as Record<string, unknown>;
  if (Object.keys(one).some((field) => !["clientId", "clientSecret", "binding"].includes(field))) throw new InvalidOAuthBinding();
  const client = { clientId: typeof one.clientId === "string" && one.clientId.length > 0 && one.clientId.length <= 4096 ? one.clientId : text(undefined, 4096), clientSecret: typeof one.clientSecret === "string" && one.clientSecret.length > 0 && one.clientSecret.length <= 4096
    ? one.clientSecret : text(undefined, 4096) };
  return { client, ...(one.binding === undefined ? {} : { binding: parseOAuthBinding(one.binding) }) };
}

/** A token response can confirm a sealed destination, never select a replacement one. */
export function validateOAuthTokenOrigins(authKind: OAuthAuthKind, binding: OAuthBinding | undefined, fields: TokenResponseFields, initial: boolean, admits?: (address: string) => boolean): void {
  if (initial) for (const field of authKind.requiredInitialTokenFields ?? []) {
    const value = fields[field];
    if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > 2048 || /[\u0000-\u001f\u007f]/.test(value)) throw new InvalidOAuthBinding();
  }
  const field = authKind.tokenResponseOriginField;
  if (!field) return;
  if (!binding || (initial && fields[field] === undefined)) throw new InvalidOAuthBinding();
  if (fields[field] !== undefined && declaredConnectionOrigin(authKind, fields[field], admits) !== binding.apiOrigin) throw new InvalidOAuthBinding();
}

export function validateOAuthCallback(authKind: OAuthAuthKind, binding: OAuthBinding | undefined, input: { readonly location?: string; readonly accountsServer?: string }): void {
  if (!authKind.regionOrigins) {
    if (input.location !== undefined || input.accountsServer !== undefined) throw new InvalidOAuthBinding();
    return;
  }
  const row = binding?.region ? authKind.regionOrigins[binding.region] : undefined;
  if (!row || (input.location !== undefined && input.location !== row.callbackLocation) ||
      (input.accountsServer !== undefined && input.accountsServer !== row.accountsServer)) throw new InvalidOAuthBinding();
}
