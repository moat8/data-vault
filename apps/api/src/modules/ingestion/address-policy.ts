import { ADDRCONFIG } from "node:dns";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/**
 * **Which addresses the runtime will open a connection to**.
 *
 * The table and the reasons; **`transport.ts` is where the argument is** — why an address check
 * belongs beside the name check, how an answer is pinned to the connection that uses it, and what a
 * literal destination is and is not put through. This file answers one question: *given an address,
 * may we reach it?*
 *
 * A vendored read reaches this because every request it makes is performed by our
 * transport, and the native Sources reach it because they always did.
 *
 * ⚠ **The vendor's own check is replaced rather than inherited, and this is what replaces it.**
 * Theirs (`airweave/platform/utils/ssrf.py`) parses a literal, matches a host name against a static
 * list and — in its own words — performs *"no DNS resolution"*, leaving rebinding to *"egress
 * controls"* we do not have; its redirect hook re-runs the same string comparison. It is reached
 * only from their pydantic config validators, so nothing on our request path calls it at all
 * [`vendored-budget-and-address.test.ts` proves that by poisoning it].
 *
 * ## What a refusal is about, and what it is not
 *
 * A refused address is not a provider fact and not a plugin bug: it is *the runtime will not make
 * this call*. It therefore reaches a classifier as an error of ours rather than as a status, and on
 * the vendored path it becomes `fatal` and never `retry` — a destination the policy refuses is not a
 * provider having a bad ten minutes [`python/moat8_source_worker/failures.py`].
 */

/** One answer from a resolver: an address, and which family it belongs to. */
export interface ResolvedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

/**
 * What turns a host name into addresses. Injected so a test can drive the policy without a DNS
 * server, exactly as `fetchImpl` is injected so it can drive the adapter without a network.
 */
export type AddressResolver = (hostname: string) => Promise<readonly ResolvedAddress[]>;

/**
 * The real one: the machine's own resolver, in the order it answers.
 *
 * ⚠ **`ADDRCONFIG`, and it is not decoration.** `net.connect` asks for it on every lookup it makes,
 * and it is what stops a host with no IPv6 of its own being handed `AAAA` records it can only fail
 * to connect to. Resolving here rather than inside the connect is what put that hint at risk
 * [`transport.ts`], so it is asked for by name — and the `family` half of the same bargain is
 * honoured where the connect states it, in `answersForLookup`.
 */
export const systemAddressResolver: AddressResolver = async (hostname) => {
  const answers = await lookup(hostname, { all: true, verbatim: true, hints: ADDRCONFIG });
  return answers.map((answer) => ({ address: answer.address, family: answer.family === 6 ? 6 : 4 }));
};

/** What `net.connect` states about the answers it wants — the subset this policy can honour. */
export interface LookupPreference {
  /** `4`, `6`, or `0`/absent for "either". */
  readonly family?: number;
  /** Passed through for the reader's sake; `ADDRCONFIG` is honoured at resolution, not here. */
  readonly hints?: number;
}

/**
 * The validated answers a connect may have, given what it asked for.
 *
 * ⚠ **This exists because the pin took a decision away from `net.connect`.** Its own lookup would
 * have been handed `family` and `hints` and would have filtered by them; ours answers from a list
 * resolved earlier, so unless it filters too, a `connect` that asked for IPv4 is handed an IPv6
 * address and dials it — which on a dual-stack provider read from an IPv4-only host is a failure
 * for every request rather than a fallback. Order is preserved, because the order is the resolver's
 * opinion about which address to try first.
 */
export function answersForLookup(
  addresses: readonly ResolvedAddress[],
  preference: LookupPreference,
): readonly ResolvedAddress[] {
  const family = preference.family ?? 0;
  if (family !== 4 && family !== 6) return addresses;
  return addresses.filter((answer) => answer.family === family);
}

/**
 * Thrown before a socket opens, when the destination — or what it resolves to — is an address the
 * runtime refuses.
 *
 * ⚠ **The message names our check on purpose.** On the vendored path this string is what crosses
 * back to the worker, becomes a `ChannelRequestRefused` in httpx's own family, and ends the read as
 * `fatal` carrying this reason. A reason that said only *refused* would be indistinguishable from
 * the vendor's own refusal.
 */
export class DestinationAddressRefused extends Error {
  /** `address` is absent when there was no answer to name — see `reason`, which then says so. */
  constructor(host: string, address: string | undefined, reason: string) {
    super(
      `refusing to open a connection to ${host}: ` +
        (address === undefined ? reason : `it resolves to ${address}, which is ${reason}`) +
        " — the Source Runtime re-validates a destination after DNS, and none of the vendor's own address checking is relied on",
    );
    this.name = "DestinationAddressRefused";
  }
}

/**
 * **Why this address is refused, or `undefined` when it is one the runtime may reach.**
 *
 * The direction of the answer is the design: everything is reachable *except* the ranges named
 * below, because a policy written the other way round — an allowlist of the public internet — is a
 * policy that refuses every provider the day IANA allocates a block.
 *
 * ⚠ **Anything that is not an address at all is refused.** A resolver that answers a name, an empty
 * string or something unparseable must not be able to talk this function into *carry on*: the one
 * thing a security check may never say is *I do not know what this is*.
 */
export function refusedAddressReason(address: string): string | undefined {
  const version = isIP(address);
  if (version === 4) return refusedIPv4Reason(address);
  if (version === 6) return refusedIPv6Reason(address);
  return `not an address at all (${address === "" ? "the empty string" : address})`;
}

/**
 * The IPv4 ranges, in the order a reader would want to meet them.
 *
 * The documentation ranges (192.0.2/24, 198.51.100/24, 203.0.113/24) are deliberately **not** here:
 * they are ordinary unroutable-but-public addresses, and a test that wants *an address the policy
 * allows* should have one it can write down without borrowing somebody's real server.
 */
function refusedIPv4Reason(address: string): string | undefined {
  const [a = 0, b = 0, c = 0] = address.split(".").map(Number);
  if (a === 0) return "the unspecified block (0.0.0.0/8)";
  if (a === 10) return "a private address (10.0.0.0/8)";
  if (a === 127) return "a loopback address (127.0.0.0/8)";
  if (a === 100 && b >= 64 && b <= 127) return "a carrier-grade NAT address (100.64.0.0/10)";
  if (a === 169 && b === 254) return "a link-local address (169.254.0.0/16), where a cloud instance's metadata service lives";
  if (a === 172 && b >= 16 && b <= 31) return "a private address (172.16.0.0/12)";
  if (a === 192 && b === 0 && c === 0) return "an IETF protocol assignment (192.0.0.0/24)";
  if (a === 192 && b === 168) return "a private address (192.168.0.0/16)";
  if (a === 192 && b === 88 && c === 99) return "a 6to4 relay anycast address (192.88.99.0/24)";
  if (a === 198 && (b === 18 || b === 19)) return "a benchmarking address (198.18.0.0/15)";
  if (a >= 224 && a < 240) return "a multicast address (224.0.0.0/4)";
  if (a >= 240) return "a reserved address (240.0.0.0/4), the broadcast address included";
  return undefined;
}

/**
 * The IPv6 ranges — and, first, the **six** ways an IPv4 address can arrive wearing IPv6 clothes.
 *
 * ⚠⚠ **The embedded forms are the ones that get forgotten, and there are more of them than anybody
 * remembers.** `::ffff:169.254.169.254` is the metadata service; so is `2002:a9fe:a9fe::`, which
 * carries the same address in a 6to4 prefix and looks nothing like it. A check that reads the
 * string, sees a colon and consults an IPv6 list only would wave both through. The vendor's own
 * module unpacks the mapped form and stops there.
 *
 * Each embedded address is decoded and put through the **IPv4** table, so the two tables cannot
 * drift: adding a range to `refusedIPv4Reason` covers all six spellings of it at once.
 */
function refusedIPv6Reason(address: string): string | undefined {
  const groups = expandIPv6(address);
  if (groups === undefined) return `not an address this policy can parse (${address})`;

  if (groups.every((group) => group === 0)) return "the unspecified address (::)";
  if (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1) return "a loopback address (::1)";

  // ⚠ A prefix whose *whole range* is refused, rather than one carrying an address to decode: the
  // position of the embedded IPv4 inside RFC 8215's local-use prefix depends on the prefix length
  // the operator chose, so there is no one place to read it from. Nothing on the
  // public internet is reachable through it, so the range goes entire.
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 0x0001) {
    return "a local-use NAT64 address (64:ff9b:1::/48)";
  }

  for (const embedded of embeddedIPv4(groups)) {
    const reason = refusedIPv4Reason(embedded.address);
    if (reason !== undefined) return `${reason}, carried inside an IPv6 address as ${embedded.form} (${address})`;
  }

  const first = groups[0] ?? 0;
  if ((first & 0xffc0) === 0xfe80) return "a link-local address (fe80::/10)";
  if ((first & 0xffc0) === 0xfec0) return "a site-local address (fec0::/10), deprecated and never routable";
  if ((first & 0xfe00) === 0xfc00) return "a unique-local address (fc00::/7)";
  if ((first & 0xff00) === 0xff00) return "a multicast address (ff00::/8)";
  return undefined;
}

/** One IPv4 address found inside an IPv6 one, and which spelling carried it. */
interface EmbeddedIPv4 {
  readonly address: string;
  readonly form: string;
}

/**
 * Every IPv4 address an IPv6 one carries — usually none, sometimes two.
 *
 * A list rather than one answer, because Teredo carries **both** its relay server's address and the
 * client's, and either of them being somewhere we refuse is a reason not to go.
 */
function embeddedIPv4(groups: readonly number[]): EmbeddedIPv4[] {
  const zeroThrough = (upTo: number): boolean => groups.slice(0, upTo).every((group) => group === 0);
  const dotted = (high = 0, low = 0): string => `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
  const tail = (): string => dotted(groups[6], groups[7]);
  const found: EmbeddedIPv4[] = [];

  // `::ffff:a.b.c.d` — the mapped form, and by far the common one.
  if (zeroThrough(5) && groups[5] === 0xffff) found.push({ address: tail(), form: "IPv4-mapped ::ffff:0:0/96" });
  // `::ffff:0:a.b.c.d` — SIIT's IPv4-**translated** form, one group along from the mapped one and
  // the reason reading `ffff` anywhere is not a check [RFC 2765].
  else if (zeroThrough(4) && groups[4] === 0xffff && groups[5] === 0) {
    found.push({ address: tail(), form: "IPv4-translated ::ffff:0:0:0/96" });
  }
  // `64:ff9b::a.b.c.d` — the well-known NAT64 prefix, which a resolver behind one answers with.
  else if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups.slice(2, 6).every((group) => group === 0)) {
    found.push({ address: tail(), form: "well-known NAT64 64:ff9b::/96" });
  }
  // `::a.b.c.d` — the deprecated compatible form. `::` and `::1` are answered by the caller, so
  // anything reaching here with six leading zero groups is carrying an address rather than being one.
  else if (zeroThrough(6)) found.push({ address: tail(), form: "IPv4-compatible ::/96" });

  // `2002:aabb:ccdd::/16` — 6to4, whose embedded address sits in the *second and third* groups and
  // therefore hides in plain sight: `2002:7f00:1::1` is `127.0.0.1` with a suffix of its own.
  if (groups[0] === 0x2002) found.push({ address: dotted(groups[1], groups[2]), form: "6to4 2002::/16" });

  // `2001:0:<server>:<flags>:<port>:<client>` — Teredo. The client's address is stored **inverted**,
  // which is exactly the kind of encoding a string comparison cannot see through.
  if (groups[0] === 0x2001 && groups[1] === 0x0000) {
    found.push({ address: dotted(groups[2], groups[3]), form: "a Teredo relay (2001::/32)" });
    found.push({ address: dotted(~(groups[6] ?? 0) & 0xffff, ~(groups[7] ?? 0) & 0xffff), form: "a Teredo client (2001::/32)" });
  }
  return found;
}

/**
 * The eight 16-bit groups of an IPv6 address, `::` expanded and an IPv4 tail folded in.
 *
 * `node:net`'s `isIP` has already said this is an IPv6 address by the time this runs, so this is
 * expansion rather than validation — but it answers `undefined` rather than a wrong shape for
 * anything it cannot expand, and `refusedIPv6Reason` refuses on that answer.
 */
function expandIPv6(address: string): number[] | undefined {
  const text = address.split("%")[0] ?? "";
  const halves = text.split("::");
  if (halves.length > 2) return undefined;

  const head = groupsOf(halves[0] ?? "");
  const tail = halves.length === 2 ? groupsOf(halves[1] ?? "") : [];
  if (head === undefined || tail === undefined) return undefined;

  if (halves.length === 1) return head.length === 8 ? head : undefined;
  const missing = 8 - head.length - tail.length;
  if (missing < 0) return undefined;
  return [...head, ...new Array<number>(missing).fill(0), ...tail];
}

function groupsOf(text: string): number[] | undefined {
  if (text === "") return [];
  const parts = text.split(":");
  const groups: number[] = [];
  for (const [at, part] of parts.entries()) {
    if (part.includes(".")) {
      // An IPv4 tail is two groups, and it may only be the last part.
      if (at !== parts.length - 1 || isIP(part) !== 4) return undefined;
      const [a = 0, b = 0, c = 0, d = 0] = part.split(".").map(Number);
      groups.push(((a << 8) | b) & 0xffff, ((c << 8) | d) & 0xffff);
      continue;
    }
    if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return undefined;
    groups.push(Number.parseInt(part, 16));
  }
  return groups;
}
