import { isIP } from "node:net";
import { normalizedName, SPECIAL_USE_SUFFIXES } from "../../platform/net/outbound-address-guard.js";
import { refusedAddressReason } from "./address-policy.js";

/** A budget declaration whose host is supplied by one Connection, not by the plugin at boot. */
export const CONNECTION_HTTP_BUDGET = "$connection";

/**
 * A customer-supplied HTTP destination. The Source Runtime calls this before constructing a
 * credential-bearing transport; the transport still validates and pins every DNS answer.
 * The first supported shape is a public HTTPS origin, not an arbitrary URL or private route.
 */
export function connectionHttpOrigin(
  value: unknown,
  /** `OUTBOUND_GUARD_ALLOW`'s membership test: a literal address it lists is admitted, over plain `http` too. */
  admits: (address: string) => boolean = () => false,
  hostSuffix?: string,
): string {
  // With a suffix, every refusal says what the address should look like — the likeliest slip is a
  // path or `http:`, and `https://<name>.suffix` is the answer to all of them.
  const refused = () =>
    new InvalidConnectionHttpOrigin(hostSuffix === undefined ? undefined : `This Source needs its address as https://<name>${hostSuffix}`);
  if (typeof value !== "string" || value.trim() !== value || value.length > 2048) {
    throw refused();
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw refused();
  }
  if (
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw refused();
  }
  const hostname = normalizedName(url.hostname).replace(/^\[|\]$/g, "");
  const literal = isIP(hostname) !== 0;
  if (literal && admits(hostname) && (url.protocol === "http:" || url.protocol === "https:")) {
    return originOf(url, hostname);
  }
  if (url.protocol !== "https:") throw refused();
  if (
    !hostname ||
    hostname.includes("%") ||
    (!literal &&
      (hostname.split(".").length < 2 ||
        SPECIAL_USE_SUFFIXES.some((suffix) => hostname === suffix || hostname.endsWith(`.${suffix}`)))) ||
    (literal && refusedAddressReason(hostname) !== undefined)
  ) {
    throw refused();
  }
  // No port either: a store has its Admin API on the default one.
  if (hostSuffix !== undefined && (url.port !== "" || !matchesSingleLabelSuffix(hostname, hostSuffix))) throw refused();
  return originOf(url, hostname);
}

function matchesSingleLabelSuffix(hostname: string, suffix: string): boolean {
  if (!suffix.startsWith(".")) return false;
  const name = hostname.slice(0, -suffix.length);
  return hostname.endsWith(suffix) && name.length > 0 && !name.includes(".");
}

/** `url.origin` keeps a trailing dot on the host; two spellings of one host must give one origin. */
function originOf(url: URL, hostname: string): string {
  const host = hostname.includes(":") ? `[${hostname}]` : hostname;
  return `${url.protocol}//${host}${url.port ? `:${url.port}` : ""}`;
}

export class InvalidConnectionHttpOrigin extends Error {
  constructor(message = "This Source needs a public HTTPS origin without a path, credentials, query or fragment") {
    super(message);
    this.name = "InvalidConnectionHttpOrigin";
  }
}
