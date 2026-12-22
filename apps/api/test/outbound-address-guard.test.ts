import { createSocket, type Socket } from "node:dgram";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createOutboundAddressGuard, OutboundGuardFailure } from "../src/platform/net/outbound-address-guard.js";

/**
 * **No dial reaches a private address**.
 *
 * This file is the evidence for the outbound address guard. Every expected verdict is written out by hand from the IANA special-purpose
 * registries, never recomputed from the guard's own lists.
 *
 * Every name is under `example.com`. The addresses cannot all be documentation ranges —
 * those are refused, which is the point — so an admitted address is a well-known public resolver or
 * a public neighbour chosen only for where it sits; nothing here dials any of them.
 */

const guard = createOutboundAddressGuard({});

/** `[range, refused inside it, admitted neighbours just outside it]`. */
const IPV4_TABLE: ReadonlyArray<readonly [string, readonly string[], readonly string[]]> = [
  ["0.0.0.0/8", ["0.0.0.0", "0.255.255.255"], ["1.0.0.1"]],
  ["10.0.0.0/8", ["10.0.0.1", "10.255.255.255"], ["9.255.255.255", "11.0.0.1"]],
  ["100.64.0.0/10", ["100.64.0.1", "100.127.255.255"], ["100.63.255.255", "100.128.0.1"]],
  ["127.0.0.0/8", ["127.0.0.1", "127.255.255.254"], ["126.255.255.255", "128.0.0.1"]],
  ["169.254.0.0/16", ["169.254.169.254", "169.254.0.1"], ["169.253.255.255", "169.255.0.1"]],
  ["172.16.0.0/12", ["172.16.0.1", "172.31.255.255"], ["172.15.255.255", "172.32.0.1"]],
  ["192.0.0.0/24", ["192.0.0.1", "192.0.0.255"], ["191.255.255.255", "192.0.1.1"]],
  ["192.0.2.0/24", ["192.0.2.1", "192.0.2.255"], ["192.0.1.255", "192.0.3.1"]],
  ["192.168.0.0/16", ["192.168.0.1", "192.168.255.255"], ["192.167.255.255", "192.169.0.1"]],
  ["198.18.0.0/15", ["198.18.0.1", "198.19.255.255"], ["198.17.255.255", "198.20.0.1"]],
  ["198.51.100.0/24", ["198.51.100.1", "198.51.100.255"], ["198.51.99.255", "198.51.101.1"]],
  ["203.0.113.0/24", ["203.0.113.1", "203.0.113.255"], ["203.0.112.255", "203.0.114.1"]],
  ["224.0.0.0/4", ["224.0.0.1", "239.255.255.255"], ["223.255.255.255"]],
  ["240.0.0.0/4", ["240.0.0.1", "255.255.255.255"], ["223.255.255.254"]],
];

describe("judge — IPv4, the IANA special-purpose registry whole", () => {
  it.each(IPV4_TABLE)("refuses %s and admits its neighbours", (_range, refused, admitted) => {
    for (const address of refused) expect(guard.judge(address), address).toBe("refused");
    for (const address of admitted) expect(guard.judge(address), address).toBe("allowed");
  });

  it("admits the public resolvers the assessor will look for", () => {
    expect(guard.judge("8.8.8.8")).toBe("allowed");
    expect(guard.judge("1.0.0.1")).toBe("allowed");
  });
});

/** Global unicast is `2000::/3`; these four blocks inside it are not globally reachable. */
const IPV6_CARVE_OUTS: ReadonlyArray<readonly [string, readonly string[], readonly string[]]> = [
  ["2001::/23", ["2001::1", "2001:2::1", "2001:1ff:ffff::1"], ["2001:200::1"]],
  ["2001:db8::/32", ["2001:db8::1", "2001:db8:ffff:ffff::1"], ["2001:db7:ffff::1", "2001:db9::1"]],
  ["2002::/16", ["2002::1", "2002:c000:204::1"], ["2001:ffff::1", "2003::1"]],
  ["3fff::/20", ["3fff::1", "3fff:fff:ffff::1"], ["3ffe:ffff::1", "3fff:1000::1"]],
];

describe("judge — IPv6, admitted only inside global unicast", () => {
  it("admits a global IPv6 address", () => {
    expect(guard.judge("2606:4700:4700::1111")).toBe("allowed");
    expect(guard.judge("2a00:1450:4001::1")).toBe("allowed");
  });

  it("refuses just outside 2000::/3 on both sides", () => {
    expect(guard.judge("1fff:ffff:ffff:ffff:ffff:ffff:ffff:ffff")).toBe("refused");
    expect(guard.judge("4000::1")).toBe("refused");
    expect(guard.judge("2000::1")).toBe("allowed");
    expect(guard.judge("3ffe:ffff:ffff:ffff:ffff:ffff:ffff:ffff")).toBe("allowed");
  });

  it.each(IPV6_CARVE_OUTS)("refuses %s inside global unicast and admits its neighbours", (_range, refused, admitted) => {
    for (const address of refused) expect(guard.judge(address), address).toBe("refused");
    for (const address of admitted) expect(guard.judge(address), address).toBe("allowed");
  });

  it("refuses everything outside global unicast without it being listed", () => {
    // Loopback, unspecified, link-local, ULA, site-local, multicast, discard, the NAT64 local-use
    // block, SRv6, dummy, IPv4-compatible and IPv4-translated.
    const outside = [
      "::",
      "::1",
      "fe80::1",
      "fc00::1",
      "fd12:3456:789a::1",
      "fec0::1",
      "ff02::1",
      "100::1",
      "64:ff9b:1::1",
      "5f00::1",
      "100:0:0:1::1",
      "::a00:1",
      "::ffff:0:a00:1",
    ];
    for (const address of outside) expect(guard.judge(address), address).toBe("refused");
  });

  it("reads upper-case spellings the same way", () => {
    expect(guard.judge("2606:4700:4700::1111".toUpperCase())).toBe("allowed");
    expect(guard.judge("FE80::1")).toBe("refused");
  });

  it("refuses an address carrying a zone, which is link-scoped by definition", () => {
    expect(guard.judge("fe80::1%eth0")).toBe("refused");
    expect(guard.judge("2606:4700:4700::1111%eth0")).toBe("refused");
  });
});

describe("judge — embedded IPv4 is judged by its IPv4", () => {
  it("judges IPv4-mapped by the IPv4, in the dotted and the hex spelling", () => {
    // `::ffff:0:0/96` is never a rule: as a BlockList rule it matched every IPv4 address (B4).
    expect(guard.judge("::ffff:8.8.8.8")).toBe("allowed");
    expect(guard.judge("::ffff:808:808")).toBe("allowed");
    expect(guard.judge("::ffff:10.0.0.1")).toBe("refused");
    expect(guard.judge("::ffff:a00:1")).toBe("refused");
    expect(guard.judge("::ffff:127.0.0.1")).toBe("refused");
    expect(guard.judge("0:0:0:0:0:ffff:a9fe:a9fe")).toBe("refused");
  });

  it("unwraps NAT64 and judges the IPv4 inside", () => {
    expect(guard.judge("64:ff9b::a00:1")).toBe("refused");
    expect(guard.judge("64:ff9b::10.0.0.1")).toBe("refused");
    expect(guard.judge("64:ff9b::a9fe:a9fe")).toBe("refused");
    expect(guard.judge("64:ff9b::808:808")).toBe("allowed");
    expect(guard.judge("64:ff9b:0:0:0:0:808:808")).toBe("allowed");
    expect(guard.judge("0064:ff9b::0808:0808")).toBe("allowed");
  });
});

describe("judge — OUTBOUND_GUARD_ALLOW admits listed subnets in addition to the rule", () => {
  // The integration project's list (§3.4): loopback both ways and the compose network.
  const allowing = createOutboundAddressGuard({ allow: ["127.0.0.0/8", "::1/128", "172.16.0.0/12"] });

  it("admits addresses inside a listed subnet, however they are spelled", () => {
    expect(allowing.judge("127.0.0.1")).toBe("allowed");
    expect(allowing.judge("::1")).toBe("allowed");
    expect(allowing.judge("172.20.0.5")).toBe("allowed");
    expect(allowing.judge("::ffff:127.0.0.1")).toBe("allowed");
  });

  it("admits() is the allowlist alone: a public address is allowed by the rule, not admitted by the list", () => {
    expect(allowing.admits("127.0.0.1")).toBe(true);
    expect(allowing.admits("::ffff:172.20.0.5")).toBe(true);
    expect(allowing.admits("8.8.8.8")).toBe(false);
    expect(allowing.admits("10.0.0.1")).toBe(false);
    expect(allowing.admits("metabase.example.com")).toBe(false);
    expect(createOutboundAddressGuard().admits("127.0.0.1")).toBe(false);
  });

  it("exempts nothing else, and the rule still admits what it admitted", () => {
    expect(allowing.judge("10.0.0.1")).toBe("refused");
    expect(allowing.judge("169.254.169.254")).toBe("refused");
    expect(allowing.judge("::2")).toBe("refused");
    expect(allowing.judge("fe80::1")).toBe("refused");
    expect(allowing.judge("8.8.8.8")).toBe("allowed");
    expect(allowing.judge("2606:4700:4700::1111")).toBe("allowed");
  });

  it("never lets an IPv6 entry admit IPv4 addresses through the mapped form", () => {
    // BlockList matches an IPv4 check against IPv6 rules through `::ffff:a.b.c.d` (B4); an allowlist
    // entry naming the mapped block must not quietly exempt the whole private IPv4 space.
    const mappedEntry = createOutboundAddressGuard({ allow: ["::ffff:0:0/96"] });
    expect(mappedEntry.judge("10.0.0.1")).toBe("refused");
    expect(mappedEntry.judge("127.0.0.1")).toBe("refused");
  });
});

describe("judge — what is not an address", () => {
  it("refuses anything net.isIP does not call an address, failing closed", () => {
    // `127.1` and `2130706433` are names to `resolve` (§3.1); to `judge` they are simply not addresses.
    for (const text of ["", "localhost", "db.example.com", "127.1", "2130706433", "[::1]", "10.0.0.0/8"]) {
      expect(guard.judge(text), text).toBe("refused");
    }
  });
});

/**
 * An injected resolver: the guard's one test seam (§3.4, Testing Decisions). Answers from a table
 * and counts every question, so "refused before any lookup" is observable as "never asked".
 */
function tableResolver(answers: Readonly<Record<string, { v4?: string[] | string; v6?: string[] | string }>>) {
  const asked: string[] = [];
  const answer = (hostname: string, family: "v4" | "v6") => {
    asked.push(`${family} ${hostname}`);
    const entry = answers[hostname]?.[family] ?? "ENOTFOUND";
    if (typeof entry === "string") return Promise.reject(Object.assign(new Error(`query ${entry} ${hostname}`), { code: entry, hostname }));
    return Promise.resolve(entry);
  };
  return {
    asked,
    resolver: () => ({
      resolve4: (hostname: string) => answer(hostname, "v4"),
      resolve6: (hostname: string) => answer(hostname, "v6"),
      cancel: () => {},
    }),
  };
}

const live = () => new AbortController().signal;

describe("resolve — the name rule, before any lookup", () => {
  it.each([
    ["a single label", "postgres"],
    ["a single label with a trailing dot", "redis."],
    ["a special-use suffix in capitals", "X.INTERNAL"],
    ["the cloud metadata name", "metadata.google.internal"],
    ["home.arpa", "a.home.arpa"],
    ["home.arpa itself", "home.arpa"],
    [".localhost", "db.localhost"],
    [".local", "printer.local."],
    ["a bare number", "2130706433"],
    ["an empty label", "db..example.com"],
    ["nothing at all", ""],
    ["a lone dot", "."],
  ])("refuses %s (%j) without asking the resolver", async (_what, hostname) => {
    const { asked, resolver } = tableResolver({});
    const guarded = createOutboundAddressGuard({ resolver });

    await expect(guarded.resolve(hostname, live())).rejects.toMatchObject({ stage: "guard", code: "refused" });
    expect(asked).toEqual([]);
  });
});

describe("resolve — an IP literal is judged, never looked up", () => {
  it("returns an admitted literal as itself and refuses a private one", async () => {
    const { asked, resolver } = tableResolver({});
    const guarded = createOutboundAddressGuard({ resolver });

    await expect(guarded.resolve("8.8.8.8", live())).resolves.toEqual({ hostname: "8.8.8.8", address: "8.8.8.8", family: 4 });
    await expect(guarded.resolve("2606:4700:4700::1111", live())).resolves.toEqual({
      hostname: "2606:4700:4700::1111",
      address: "2606:4700:4700::1111",
      family: 6,
    });
    await expect(guarded.resolve("10.0.0.1", live())).rejects.toMatchObject({ stage: "guard", code: "refused" });
    await expect(guarded.resolve("::1", live())).rejects.toMatchObject({ stage: "guard", code: "refused" });
    await expect(guarded.resolve("::ffff:127.0.0.1", live())).rejects.toMatchObject({ stage: "guard", code: "refused" });
    expect(asked).toEqual([]);
  });

  it("admits a literal inside OUTBOUND_GUARD_ALLOW, the way every test and developer dials", async () => {
    const guarded = createOutboundAddressGuard({ allow: ["127.0.0.0/8"], resolver: tableResolver({}).resolver });

    await expect(guarded.resolve("127.0.0.1", live())).resolves.toMatchObject({ address: "127.0.0.1", family: 4 });
  });
});

describe("resolve — a name: every address judged, one returned", () => {
  it("asks for both families and returns the first IPv4, whatever order they came in", async () => {
    const { asked, resolver } = tableResolver({
      "db.example.com": { v4: ["203.0.114.10", "203.0.114.11"], v6: ["2001:4860:4860::8888"] },
    });
    const guarded = createOutboundAddressGuard({ resolver });

    await expect(guarded.resolve("DB.Example.com.", live())).resolves.toEqual({
      hostname: "db.example.com",
      address: "203.0.114.10",
      family: 4,
    });
    expect(asked.sort()).toEqual(["v4 db.example.com", "v6 db.example.com"]);
  });

  it("falls back to the first IPv6 when there is no IPv4", async () => {
    const { resolver } = tableResolver({ "v6only.example.com": { v4: "ENODATA", v6: ["2001:4860:4860::8844", "2606:4700::1"] } });
    const guarded = createOutboundAddressGuard({ resolver });

    await expect(guarded.resolve("v6only.example.com", live())).resolves.toEqual({
      hostname: "v6only.example.com",
      address: "2001:4860:4860::8844",
      family: 6,
    });
  });

  it("refuses a name if any one of its addresses is refused", async () => {
    const { resolver } = tableResolver({
      "rebind.example.com": { v4: ["203.0.114.10", "169.254.169.254"], v6: ["2606:4700::1"] },
      "mixed6.example.com": { v4: ["203.0.114.10"], v6: ["2606:4700::1", "fd00::1"] },
    });
    const guarded = createOutboundAddressGuard({ resolver });

    await expect(guarded.resolve("rebind.example.com", live())).rejects.toMatchObject({ stage: "guard", code: "refused" });
    await expect(guarded.resolve("mixed6.example.com", live())).rejects.toMatchObject({ stage: "guard", code: "refused" });
  });

  it("proceeds on the family that answered when the other failed", async () => {
    const { resolver } = tableResolver({ "flaky.example.com": { v4: ["203.0.114.10"], v6: "ETIMEOUT" } });
    const guarded = createOutboundAddressGuard({ resolver });

    await expect(guarded.resolve("flaky.example.com", live())).resolves.toMatchObject({ address: "203.0.114.10" });
  });

  it("fails at resolve, not at the guard, for a name with no address", async () => {
    const { resolver } = tableResolver({
      "nx.example.com": { v4: "ENOTFOUND", v6: "ENOTFOUND" },
      "empty.example.com": { v4: "ENODATA", v6: "ENODATA" },
      "half.example.com": { v4: "ETIMEOUT", v6: "ENODATA" },
      "nothing.example.com": { v4: [], v6: [] },
    });
    const guarded = createOutboundAddressGuard({ resolver });

    await expect(guarded.resolve("nx.example.com", live())).rejects.toMatchObject({ stage: "resolve", code: "ENOTFOUND" });
    await expect(guarded.resolve("empty.example.com", live())).rejects.toMatchObject({ stage: "resolve", code: "ENODATA" });
    // "ENOTFOUND/ENODATA when either said so" — ahead of the other family's resolver failure.
    await expect(guarded.resolve("half.example.com", live())).rejects.toMatchObject({ stage: "resolve", code: "ENODATA" });
    await expect(guarded.resolve("nothing.example.com", live())).rejects.toMatchObject({ stage: "resolve", code: "ENODATA" });
  });

  it("otherwise fails with the first resolver code, and drops a code outside the closed set", async () => {
    const { resolver } = tableResolver({
      "servfail.example.com": { v4: "ESERVFAIL", v6: "EREFUSED" },
      "odd.example.com": { v4: "EBADRESP", v6: "EBADRESP" },
      "odd-then-servfail.example.com": { v4: "ECONNREFUSED", v6: "ESERVFAIL" },
    });
    const guarded = createOutboundAddressGuard({ resolver });

    await expect(guarded.resolve("servfail.example.com", live())).rejects.toMatchObject({ stage: "resolve", code: "ESERVFAIL" });
    // The first *specific* fact wins (§2.5): a code outside the set does not hide one inside it.
    await expect(guarded.resolve("odd-then-servfail.example.com", live())).rejects.toMatchObject({
      stage: "resolve",
      code: "ESERVFAIL",
    });
    const odd = await guarded.resolve("odd.example.com", live()).catch((error: unknown) => error);
    expect(odd).toMatchObject({ stage: "resolve", code: undefined, message: "resolve: failed" });
  });

  it("carries no host name or address on any failure", async () => {
    const { resolver } = tableResolver({ "leaky.example.com": { v4: ["10.1.2.3"], v6: "ENODATA" } });
    const guarded = createOutboundAddressGuard({ resolver });

    for (const hostname of ["leaky.example.com", "gone.example.com", "postgres"]) {
      const failure = (await guarded.resolve(hostname, live()).catch((error: unknown) => error)) as Error;
      expect(failure).toBeInstanceOf(OutboundGuardFailure);
      expect(JSON.stringify({ ...failure, message: failure.message })).not.toMatch(/example|postgres|10\.1\.2\.3/);
      expect(failure.cause).toBeUndefined();
    }
  });
});

/**
 * The production resolver, for real: a `dns.Resolver` pointed at a UDP socket on loopback that
 * reads every query and answers none. What it cannot prove: how a real public resolver's answers
 * look.
 */
describe("resolve — the lookup is bounded and cancellable", () => {
  let blackHole: Socket;
  let server: string;

  beforeAll(async () => {
    blackHole = createSocket("udp4");
    blackHole.on("message", () => {});
    await new Promise<void>((bound) => blackHole.bind(0, "127.0.0.1", bound));
    server = `127.0.0.1:${blackHole.address().port}`;
  });

  afterAll(() => new Promise<void>((closed) => blackHole.close(() => closed())));

  it("rejects with ETIMEOUT when the resolver's own timeout runs out", async () => {
    const guarded = createOutboundAddressGuard({ dnsServers: [server], resolverTimeoutMs: 100, resolverTries: 1 });

    await expect(guarded.resolve("slow.example.com", live())).rejects.toMatchObject({ stage: "resolve", code: "ETIMEOUT" });
  });

  it("rejects with ECANCELLED as soon as its signal is aborted, long before the timeout", async () => {
    const guarded = createOutboundAddressGuard({ dnsServers: [server], resolverTimeoutMs: 10_000, resolverTries: 4 });
    const controller = new AbortController();
    const started = Date.now();
    setTimeout(() => controller.abort(), 50);

    await expect(guarded.resolve("slow.example.com", controller.signal)).rejects.toMatchObject({
      stage: "resolve",
      code: "ECANCELLED",
    });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("asks nothing when the signal was aborted before the call", async () => {
    const { asked, resolver } = tableResolver({ "db.example.com": { v4: ["203.0.114.10"] } });
    const guarded = createOutboundAddressGuard({ resolver });

    await expect(guarded.resolve("db.example.com", AbortSignal.abort())).rejects.toMatchObject({
      stage: "resolve",
      code: "ECANCELLED",
    });
    expect(asked).toEqual([]);
  });

  it("rejects with ECANCELLED on an abort mid-lookup, even with one family already answered", async () => {
    // The opener's deadline has passed by then; proceeding on the IPv4 in hand would dial after it
    // gave up. The IPv6 query never settles, as a query to a dead resolver would not.
    const controller = new AbortController();
    const guarded = createOutboundAddressGuard({
      resolver: () => ({
        resolve4: async () => ["203.0.114.10"],
        resolve6: () => {
          setTimeout(() => controller.abort(), 10);
          return new Promise<string[]>(() => {});
        },
        cancel: () => {},
      }),
    });

    await expect(guarded.resolve("db.example.com", controller.signal)).rejects.toMatchObject({ code: "ECANCELLED" });
  });
});
