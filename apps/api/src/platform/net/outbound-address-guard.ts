import { Resolver } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

/**
 * **The outbound address guard: no dial reaches a private address**.
 *
 * A customer types a host; before any socket opens toward it, this decides whether we may. It opens
 * no socket and knows no protocol. The SQL opener and the SSH tunnel opener take it as a
 * collaborator and **dial the address it returns, never the name** — so the address that was judged
 * is the address that is dialled, with no second lookup and no rebinding window between them. An
 * undici `connect.lookup` could take the same object; the HTTP transport does not adopt it and
 * borrows only `admits`, for `OUTBOUND_GUARD_ALLOW` (`modules/ingestion/transport.ts` names that gap).
 *
 * ## What is refused: every address that is not globally reachable, judged as an address
 *
 * - **IPv4**: the IANA special-purpose registry, whole — {@link REFUSED_IPV4}.
 * - **IPv6, by allowlist**: admitted only inside global unicast `2000::/3`, minus the four blocks in
 *   it that are not globally reachable. Everything else (`::1`, `fe80::/10`, `fc00::/7`, multicast,
 *   the IPv4-compatible and -translated forms, whatever the registry adds next) is refused without
 *   being listed. `::ffff:a.b.c.d` (IPv4-mapped, dotted or hex) and `64:ff9b::a.b.c.d` (NAT64)
 *   are judged by the IPv4 inside them.
 * - ⚠ **`::ffff:0:0/96` is never a BlockList rule.** `net.BlockList` matches an IPv4 check against
 *   IPv6 rules through the mapped form, so that one rule refused *every* IPv4 address, `8.8.8.8`
 *   included. Each list below holds one family only, and a mapped address is
 *   unwrapped here before any list sees it, so no rule of one family can ever judge the other.
 * - A zone (`fe80::1%eth0`) is link-scoped by definition: refused.
 *
 * No port is refused, and our own public address is not refused (production publishes no ports but
 * the edge's).
 *
 * ## Names: a syntax rule before any lookup, then public resolvers only
 *
 * A name is lower-cased and one trailing dot stripped; then a single-label name (`postgres`, `redis`,
 * `2130706433`), an empty label, and anything under `.localhost`, `.local`, `.internal` or
 * `.home.arpa` is refused without a query. Everything else is resolved on `OUTBOUND_DNS_SERVERS`
 * with a `dns.Resolver` — **never `dns.lookup`**, which reads `/etc/hosts` and Docker's `127.0.0.11`
 * and would tell a customer that `redis.` exists in our compose network, and which can be
 * neither timed out nor cancelled. A name is refused if **any** of its addresses is.
 *
 * ## Failures carry nothing to scrub
 *
 * {@link OutboundGuardFailure} holds a stage and a bare code and nothing else: no host, no address,
 * no `cause`. The answer to a refused address is the same in text and in time whatever listens
 * there, because no socket was ever opened toward it.
 */

// ── The rule ─────────────────────────────────────────────────────────────────────────────────────

/** The IANA IPv4 special-purpose registry's non-global blocks, whole. */
const REFUSED_IPV4 = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/4",
  "240.0.0.0/4",
];

/** The only IPv6 space admitted at all. */
const GLOBAL_UNICAST_IPV6 = ["2000::/3"];

/** Inside global unicast, and still not globally reachable: IETF protocol, documentation, 6to4. */
const REFUSED_INSIDE_GLOBAL_UNICAST_IPV6 = ["2001::/23", "2001:db8::/32", "2002::/16", "3fff::/20"];

/** RFC 6761/6762/8375 special-use names; `metadata.google.internal` lives under the third. */
export const SPECIAL_USE_SUFFIXES: readonly string[] = ["localhost", "local", "internal", "home.arpa"];

/** `OUTBOUND_DNS_SERVERS`'s default: two public resolvers run by two different operators. */
export const DEFAULT_OUTBOUND_DNS_SERVERS: readonly string[] = ["1.1.1.1", "8.8.8.8"];

/**
 * The resolver's own bound: the first attempt's timeout, and attempts per server. Against two
 * servers that never answer, c-ares gave up with `ETIMEOUT` after 13 s (measured on Node 22; the
 * second round waits twice as long) — inside the opener's 20-second deadline (§2.6), so a dead
 * resolver reads as `ETIMEOUT` rather than as the deadline's `ECANCELLED`. One dead server out of
 * two costs one attempt, 2 s.
 */
const DEFAULT_RESOLVER_TIMEOUT_MS = 2_000;
const DEFAULT_RESOLVER_TRIES = 2;

// ── The interface ────────────────────────────────────────────────────────────────────────────────

export type AddressVerdict = "allowed" | "refused";

/**
 * What the opener dials. `hostname` is the name as judged — lower-cased, one trailing dot stripped —
 * which is what TLS should carry as SNI; `address` is the one address to dial.
 */
export interface CheckedAddress {
  readonly hostname: string;
  readonly address: string;
  readonly family: 4 | 6;
}

export interface OutboundAddressGuard {
  /** Pure: whether this one address may be dialled. Anything that is not an IP address is refused. */
  judge(address: string): AddressVerdict;
  /** Pure: whether `OUTBOUND_GUARD_ALLOW` lists this address — the operator's own exception, not the rule's verdict. */
  admits(address: string): boolean;
  /**
   * An IP literal is judged with no lookup; a name passes the syntax rule, is resolved on the public
   * resolvers, and every address it has is judged. Returns one address — the first IPv4, else the
   * first IPv6 — or rejects with an {@link OutboundGuardFailure}. An aborted `signal` cancels the
   * lookup and rejects with `ECANCELLED`.
   */
  resolve(hostname: string, signal: AbortSignal): Promise<CheckedAddress>;
}

/** The Nest token the process's one guard is bound under (`ingestion.module.ts`, from `config.outboundGuard`). */
export const OUTBOUND_ADDRESS_GUARD = Symbol.for("moat8:OutboundAddressGuard");

/** The part of `dns.promises.Resolver` the guard uses — and the guard's one test seam. */
export interface HostResolver {
  resolve4(hostname: string): Promise<string[]>;
  resolve6(hostname: string): Promise<string[]>;
  /** Rejects every query still pending on this resolver with `ECANCELLED`. */
  cancel(): void;
}

export interface OutboundAddressGuardOptions {
  /** `OUTBOUND_GUARD_ALLOW`: CIDRs admitted **in addition to** the rule. Development and tests only. */
  readonly allow?: readonly string[];
  /** `OUTBOUND_DNS_SERVERS`. Defaults to {@link DEFAULT_OUTBOUND_DNS_SERVERS}. */
  readonly dnsServers?: readonly string[];
  readonly resolverTimeoutMs?: number;
  readonly resolverTries?: number;
  /**
   * ⚠ **Tests only** — the integration app's resolver for synthetic `*.test` names (spec, Testing
   * Decisions). Called once per `resolve`, so `cancel()` reaches that call's queries and no other's.
   * Production never passes it: names resolve on `dnsServers`.
   */
  readonly resolver?: () => HostResolver;
}

/** The resolver's codes the rest of the system names. */
const RESOLVER_CODES = ["ENOTFOUND", "ENODATA", "ETIMEOUT", "ESERVFAIL", "EREFUSED", "ECANCELLED"] as const;

export type OutboundResolverCode = (typeof RESOLVER_CODES)[number];

/**
 * A refused or unresolvable host. `stage: "guard"` is always `code: "refused"` — a name refused by
 * the syntax rule or an address refused by the rule, told apart nowhere (§3.5). `stage: "resolve"`
 * is a name with no address (`ENOTFOUND`, `ENODATA`) or a resolver that failed; a code outside the
 * closed set is dropped to `undefined` rather than copied through.
 */
export class OutboundGuardFailure extends Error {
  constructor(
    readonly stage: "resolve" | "guard",
    readonly code: "refused" | OutboundResolverCode | undefined,
  ) {
    super(`${stage}: ${code ?? "failed"}`);
    this.name = "OutboundGuardFailure";
  }
}

// ── Parsing ──────────────────────────────────────────────────────────────────────────────────────

export interface Cidr {
  readonly network: string;
  readonly prefix: number;
  readonly family: 4 | 6;
}

/** `10.0.0.0/8` or `::1/128` as its parts, or `undefined` for anything that is not one CIDR. */
export function parseCidr(text: string): Cidr | undefined {
  const match = /^([^/]+)\/(\d{1,3})$/.exec(text.trim());
  if (!match) return undefined;
  const network = match[1]!;
  const prefix = Number(match[2]);
  const family = isIP(network);
  if (family === 0 || network.includes("%") || prefix > (family === 4 ? 32 : 128)) return undefined;
  return { network, prefix, family: family as 4 | 6 };
}

/** One family's CIDRs from `cidrs` in one BlockList; the other family's are left out (see B4 above). */
function blockListOf(cidrs: readonly string[], family: 4 | 6): BlockList {
  const list = new BlockList();
  for (const text of cidrs) {
    const cidr = parseCidr(text);
    if (cidr === undefined) throw new Error(`outbound address guard: not a CIDR: ${text}`);
    if (cidr.family === family) list.addSubnet(cidr.network, cidr.prefix, family === 4 ? "ipv4" : "ipv6");
  }
  return list;
}

/** A valid IPv6 address (as `net.isIP` says, no zone) as its eight 16-bit groups. */
function ipv6Groups(address: string): number[] {
  // A dotted tail (`::ffff:10.0.0.1`) is the last two groups written as an IPv4; rewrite it as hex.
  const lastColon = address.lastIndexOf(":");
  let text = address;
  if (address.includes(".", lastColon)) {
    const [a, b, c, d] = address.slice(lastColon + 1).split(".").map(Number) as [number, number, number, number];
    text = `${address.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const groupsOf = (part: string) => (part === "" ? [] : part.split(":").map((group) => parseInt(group, 16)));
  const [head, tail] = text.split("::") as [string, string | undefined];
  const left = groupsOf(head);
  const right = tail === undefined ? [] : groupsOf(tail);
  return [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right];
}

/** The IPv4 inside `::ffff:a.b.c.d` (IPv4-mapped) or `64:ff9b::a.b.c.d` (NAT64), else `undefined`. */
function embeddedIpv4(address: string): string | undefined {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = ipv6Groups(address) as [number, number, number, number, number, number, number, number];
  const zeroes = g2 === 0 && g3 === 0 && g4 === 0;
  const mapped = g0 === 0 && g1 === 0 && zeroes && g5 === 0xffff;
  const nat64 = g0 === 0x64 && g1 === 0xff9b && zeroes && g5 === 0;
  if (!mapped && !nat64) return undefined;
  return [g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff].join(".");
}

/** Lower-cased, one trailing dot stripped — the name every later rule reads. */
export function normalizedName(hostname: string): string {
  const lower = hostname.toLowerCase();
  return lower.endsWith(".") ? lower.slice(0, -1) : lower;
}

/** Single-label, an empty label, or special-use: refused before any lookup (§3.1). */
function isRefusedName(name: string): boolean {
  const labels = name.split(".");
  if (labels.length < 2 || labels.includes("")) return true;
  return SPECIAL_USE_SUFFIXES.some((suffix) => name === suffix || name.endsWith(`.${suffix}`));
}

function resolverCodeOf(reason: unknown): OutboundResolverCode | undefined {
  const code = (reason as { code?: unknown } | null)?.code;
  return (RESOLVER_CODES as readonly unknown[]).includes(code) ? (code as OutboundResolverCode) : undefined;
}

// ── The guard ────────────────────────────────────────────────────────────────────────────────────

export function createOutboundAddressGuard(options: OutboundAddressGuardOptions = {}): OutboundAddressGuard {
  const refusedIpv4 = blockListOf(REFUSED_IPV4, 4);
  const globalUnicast = blockListOf(GLOBAL_UNICAST_IPV6, 6);
  const refusedInsideGlobal = blockListOf(REFUSED_INSIDE_GLOBAL_UNICAST_IPV6, 6);
  const allowIpv4 = blockListOf(options.allow ?? [], 4);
  const allowIpv6 = blockListOf(options.allow ?? [], 6);

  const dnsServers = [...(options.dnsServers ?? DEFAULT_OUTBOUND_DNS_SERVERS)];
  const timeout = options.resolverTimeoutMs ?? DEFAULT_RESOLVER_TIMEOUT_MS;
  const tries = options.resolverTries ?? DEFAULT_RESOLVER_TRIES;
  // One resolver per `resolve`, because `cancel()` cancels everything pending on the resolver.
  const newResolver =
    options.resolver ??
    ((): HostResolver => {
      const resolver = new Resolver({ timeout, tries });
      resolver.setServers(dnsServers);
      return resolver;
    });

  const judgeIpv4 = (address: string): AddressVerdict =>
    allowIpv4.check(address, "ipv4") || !refusedIpv4.check(address, "ipv4") ? "allowed" : "refused";

  const judge = (address: string): AddressVerdict => {
    const family = isIP(address);
    if (family === 4) return judgeIpv4(address);
    if (family !== 6 || address.includes("%")) return "refused";
    const ipv4 = embeddedIpv4(address);
    if (ipv4 !== undefined) return judgeIpv4(ipv4);
    if (allowIpv6.check(address, "ipv6")) return "allowed";
    return globalUnicast.check(address, "ipv6") && !refusedInsideGlobal.check(address, "ipv6") ? "allowed" : "refused";
  };

  const admits = (address: string): boolean => {
    const family = isIP(address);
    if (family === 4) return allowIpv4.check(address, "ipv4");
    if (family !== 6 || address.includes("%")) return false;
    const ipv4 = embeddedIpv4(address);
    return ipv4 !== undefined ? allowIpv4.check(ipv4, "ipv4") : allowIpv6.check(address, "ipv6");
  };

  /**
   * Both families at once, settled — or `ECANCELLED` the moment `signal` aborts, even when one family
   * has already answered: an answer the opener gave up waiting for is not one it may dial on.
   */
  const lookUp = async (name: string, signal: AbortSignal) => {
    const resolver = newResolver();
    let onAbort: () => void = () => {};
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => {
        resolver.cancel();
        reject(new OutboundGuardFailure("resolve", "ECANCELLED"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([Promise.allSettled([resolver.resolve4(name), resolver.resolve6(name)]), aborted]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  };

  return {
    judge,
    admits,

    async resolve(hostname, signal) {
      const name = normalizedName(hostname);
      const literal = isIP(name);
      if (literal !== 0) {
        if (judge(name) === "refused") throw new OutboundGuardFailure("guard", "refused");
        return { hostname: name, address: name, family: literal as 4 | 6 };
      }
      if (isRefusedName(name)) throw new OutboundGuardFailure("guard", "refused");
      if (signal.aborted) throw new OutboundGuardFailure("resolve", "ECANCELLED");

      const [v4, v6] = await lookUp(name, signal);
      const ipv4 = v4.status === "fulfilled" ? v4.value : [];
      const ipv6 = v6.status === "fulfilled" ? v6.value : [];
      if (ipv4.length === 0 && ipv6.length === 0) {
        // Neither family answered: "no such name" when either said so, else the first resolver
        // failure the closed set names (v4's before v6's). An empty answer is a name with no data.
        const codes = [v4, v6].map((result) => (result.status === "rejected" ? resolverCodeOf(result.reason) : "ENODATA"));
        const noAddress = codes.find((code) => code === "ENOTFOUND" || code === "ENODATA");
        throw new OutboundGuardFailure("resolve", noAddress ?? codes.find((code) => code !== undefined));
      }
      if ([...ipv4, ...ipv6].some((address) => judge(address) === "refused")) {
        throw new OutboundGuardFailure("guard", "refused");
      }
      // Every address was judged, so which one is dialled is not a security question; the first
      // IPv4 keeps a worker without IPv6 egress from losing an A-and-AAAA host to its AAAA (B15).
      return ipv4.length > 0
        ? { hostname: name, address: ipv4[0]!, family: 4 }
        : { hostname: name, address: ipv6[0]!, family: 6 };
    },
  };
}
