import { readFileSync, readdirSync } from "node:fs";
import { type Server, createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  DestinationAddressRefused,
  answersForLookup,
  refusedAddressReason,
  systemAddressResolver,
} from "../src/modules/ingestion/address-policy.js";
import { DestinationNotAllowed, FetchHttpTransport, HttpResponseError, ResponseTooLarge } from "../src/modules/ingestion/transport.js";
import { listenOnEphemeralPort } from "./support/ephemeral-server.js";

/**
 * The destination is re-validated after DNS, in the transport both kinds of Source
 * share**.
 *
 * The allowlist this transport has always had is a check on a *name*. It stops a Source reaching a
 * host nobody declared, and it cannot stop an allowed name from resolving to somebody's metadata
 * service — which is the whole of DNS rebinding and is the paragraph `transport.ts` used to carry
 * under *"not enforced yet"*.
 *
 * What is asserted here is the property rather than the mechanism: **an allowed name whose answer
 * is an address our policy refuses never reaches a socket**, and **the connection is made to the
 * address we validated** rather than to whatever a second query would answer. The second half is
 * why the resolver is not merely consulted: its answer is what the connection is pinned to.
 *
 * ⚠ Nothing here is vendored-specific, deliberately. `vendored-budget-and-address.test.ts` drives this very transport from inside a worker.
 */

const anAddress = (address: string) => ({ address, family: address.includes(":") ? (6 as const) : (4 as const) });

describe("which addresses the policy refuses", () => {
  it.each([
    ["127.0.0.1", "loopback"],
    ["127.13.9.4", "loopback"],
    ["0.0.0.0", "unspecified"],
    ["10.0.0.5", "private"],
    ["172.16.0.1", "private"],
    ["172.31.255.254", "private"],
    ["192.168.1.1", "private"],
    ["100.64.0.1", "carrier-grade NAT"],
    ["169.254.169.254", "link-local"],
    ["169.254.0.1", "link-local"],
    ["192.0.0.1", "IETF protocol assignment"],
    ["198.18.0.1", "benchmarking"],
    ["224.0.0.1", "multicast"],
    ["255.255.255.255", "reserved"],
    ["::1", "loopback"],
    ["::", "unspecified"],
    ["fe80::1", "link-local"],
    ["fe80:0:0:0:0:0:0:1", "link-local"],
    ["fd00:ec2::254", "unique-local"],
    ["fc00::9", "unique-local"],
    ["ff02::1", "multicast"],
    ["fec0::1", "site-local"],
    ["192.88.99.1", "6to4 relay anycast"],
    // ⚠⚠ **The six spellings of an IPv4 address inside an IPv6 one.** Every one of these is the
    // metadata service or a private host wearing a disguise, and the last three are the ones a
    // check written from memory misses: 6to4 keeps the address in the *second and third* groups,
    // Teredo stores the client's **inverted**, and the translated form sits one group along from
    // the mapped one. `address-policy.ts` decodes each and puts it through the IPv4 table.
    ["::ffff:169.254.169.254", "link-local"],
    ["::ffff:127.0.0.1", "loopback"],
    ["::ffff:10.0.0.1", "private"],
    ["::ffff:0:169.254.169.254", "link-local"],
    ["::10.0.0.1", "private"],
    ["64:ff9b::10.0.0.1", "private"],
    ["64:ff9b:1::1", "local-use NAT64"],
    ["2002:7f00:1::1", "loopback"],
    ["2002:a9fe:a9fe::", "link-local"],
    ["2002:0a00:0001::", "private"],
    ["2001:0:a00:1:1:2:3:4", "private"],
    ["2001:0:1234:5678:9abc:def0:f5ff:fffe", "private"],
  ])("refuses %s, and says it is %s", (address, why) => {
    expect(refusedAddressReason(address)).toContain(why);
  });

  it("names the disguise as well as the range, because the address alone reads as unremarkable", () => {
    // `2002:a9fe:a9fe::` is `169.254.169.254`, and nobody reading a log would know that. The reason
    // carries both halves so a refusal is legible without a calculator.
    expect(refusedAddressReason("2002:a9fe:a9fe::")).toContain("6to4 2002::/16");
    expect(refusedAddressReason("2001:0:1234:5678:9abc:def0:f5ff:fffe")).toContain("Teredo client");
    expect(refusedAddressReason("::ffff:0:10.0.0.1")).toContain("IPv4-translated");
  });

  it.each([
    "93.184.216.34",
    "203.0.113.9",
    "8.8.8.8",
    "2606:2800:220:1:248:1893:25c8:1946",
    "172.32.0.1",
    "192.169.0.1",
    "192.88.100.1",
    // A 6to4 prefix carrying a *public* address is a public address: the disguise is not the
    // offence, the range inside it is.
    "2002:cb00:7109::1",
    "2001:4860:4860::8888",
  ])(
    "allows %s, because a policy that refuses the whole internet refuses every provider",
    (address) => {
      expect(refusedAddressReason(address)).toBeUndefined();
    },
  );

  it("refuses what is not an address at all rather than passing it through", () => {
    // ⚠ The one answer a resolver must never talk us into is *I do not know what this is, carry on*.
    expect(refusedAddressReason("api.linear.app")).toBeDefined();
    expect(refusedAddressReason("")).toBeDefined();
  });
});

describe("the transport's own resolution", () => {
  const trustedService = (fetchImpl: typeof fetch) => new FetchHttpTransport({
    allowedHosts: ["api.example.test"],
    allowedOrigin: "https://api.example.test",
    validateResolvedAddresses: false,
    authorize: (request) => request,
    resolveImpl: async () => [anAddress("198.19.10.16")],
    fetchImpl,
    maxResponseBytes: 4,
  });

  it("allows VPN FakeIP answers when resolved-address validation is explicitly disabled", async () => {
    const service = trustedService(async () => new Response("{}"));
    await expect(service.send({ method: "GET", url: "https://api.example.test/x" })).resolves.toMatchObject({ status: 200 });
  });

  it.each(["https://other.example.test/x", "http://api.example.test/x"])("keeps the host and origin checks with resolved-address validation disabled: %s", async (url) => {
    const service = trustedService(async () => { throw new Error("must not fetch"); });
    await expect(service.send({ method: "GET", url })).rejects.toBeInstanceOf(DestinationNotAllowed);
  });

  it("still refuses redirects with resolved-address validation disabled", async () => {
    const service = trustedService(async (_url, options) => {
      expect(options?.redirect).toBe("manual");
      return new Response(null, { status: 302, headers: { location: "https://elsewhere.test/" } });
    });
    await expect(service.send({ method: "GET", url: "https://api.example.test/x" })).rejects.toBeInstanceOf(HttpResponseError);
  });

  it("keeps response size limits with resolved-address validation disabled", async () => {
    const service = trustedService(async () => new Response("12345"));
    await expect(service.send({ method: "GET", url: "https://api.example.test/x" })).rejects.toBeInstanceOf(ResponseTooLarge);
  });

  it("lets a request tighten the decoded stream cap without raising the transport ceiling", async () => {
    const service = trustedService(async () => new Response("12345"));
    await expect(service.send({method: "GET", url: "https://api.example.test/x", maxResponseBytes: 2})).rejects.toThrow("exceeded 2 bytes");
    await expect(service.send({method: "GET", url: "https://api.example.test/x", maxResponseBytes: 8})).rejects.toThrow("exceeded 4 bytes");
  });

  it("records response evidence before a Source-tightened stream limit rejects the body", async () => {
    const observed: string[] = [];
    const service = trustedService(async () => new Response("12345"));
    await expect(service.send({method: "GET", url: "https://api.example.test/x", maxResponseBytes: 2}, {
      beforeDispatch: async () => {observed.push("dispatch");},
      onResponse: async response => {observed.push(`status:${response.status}`);},
    })).rejects.toThrow("exceeded 2 bytes");
    expect(observed).toEqual(["dispatch", "status:200"]);
  });

  it("cancels an overflowing response stream at the request cap even with an undersized header", async () => {
    let cancelled = false;
    const service = trustedService(async () => new Response(new ReadableStream({
      start(controller) {controller.enqueue(new Uint8Array([1, 2, 3]));},
      cancel() {cancelled = true;},
    }), {headers: {"content-length": "1"}}));
    await expect(service.send({method: "GET", url: "https://api.example.test/x", maxResponseBytes: 2})).rejects.toThrow("exceeded 2 bytes");
    expect(cancelled).toBe(true);
  });

  const transport = (options: {
    readonly hosts: readonly string[];
    readonly answers: Readonly<Record<string, readonly string[]>>;
    readonly onFetch?: () => void;
  }): FetchHttpTransport =>
    new FetchHttpTransport({
      allowedHosts: [...options.hosts],
      authorize: (request) => request,
      resolveImpl: async (hostname) => (options.answers[hostname] ?? []).map(anAddress),
      fetchImpl: async () => {
        options.onFetch?.();
        return new Response("{}", { status: 200 });
      },
    });

  it("refuses an allowed name whose answer is an address the policy refuses, before a socket opens", async () => {
    // ⚠⚠ **The rebinding window, closed.** `metrics.example.test` is a host the plugin declared, so
    // the name check passes and always would have; what refuses this is the *answer*.
    let fetched = 0;
    const refusing = transport({
      hosts: ["metrics.example.test"],
      answers: { "metrics.example.test": ["169.254.169.254"] },
      onFetch: () => {
        fetched += 1;
      },
    });

    await expect(refusing.send({ method: "GET", url: "https://metrics.example.test/v1/x" })).rejects.toThrow(
      DestinationAddressRefused,
    );
    // The assertion that makes "before a socket opens" more than a claim about ordering: the thing
    // that would open one was never called.
    expect(fetched).toBe(0);
  });

  it("refuses when one answer of several is refused, because a mixed answer is the attack's shape", async () => {
    const refusing = transport({
      hosts: ["api.example.test"],
      answers: { "api.example.test": ["93.184.216.34", "127.0.0.1"] },
    });

    await expect(refusing.send({ method: "GET", url: "https://api.example.test/v1/x" })).rejects.toThrow(
      /127\.0\.0\.1/,
    );
  });

  it("refuses a resolver that answers nothing rather than connecting to whatever DNS says next", async () => {
    const refusing = transport({ hosts: ["api.example.test"], answers: {} });

    await expect(refusing.send({ method: "GET", url: "https://api.example.test/v1/x" })).rejects.toThrow(
      DestinationAddressRefused,
    );
  });

  it("still refuses a host the plugin never declared, and does not resolve it either", async () => {
    let resolved = 0;
    const refusing = new FetchHttpTransport({
      allowedHosts: ["api.example.test"],
      authorize: (request) => request,
      resolveImpl: async (hostname) => {
        resolved += 1;
        return [anAddress("93.184.216.34")];
      },
      fetchImpl: async () => new Response("{}", { status: 200 }),
    });

    await expect(refusing.send({ method: "GET", url: "https://elsewhere.test/v1/x" })).rejects.toThrow(
      DestinationNotAllowed,
    );
    expect(resolved).toBe(0);
  });

  it("does not resolve a destination that is already an address, and does not refuse it either", async () => {
    // ⚠ **The literal is the plugin's own declaration**, and the allowlist above is what checks a
    // declaration. This policy is about the answer a *name* gave — the half a declaration cannot
    // cover — which is why every fake provider in this suite is a literal `127.0.0.1:<port>` and
    // still reachable. `transport.ts`'s `#validatedAddressesFor` names where that stops being true:
    // a host list built out of a user-supplied URL, which no plugin has today.
    let resolved = 0;
    const literal = new FetchHttpTransport({
      allowedHosts: ["127.0.0.1:9"],
      authorize: (request) => request,
      resolveImpl: async () => {
        resolved += 1;
        return [anAddress("127.0.0.1")];
      },
      fetchImpl: async () => new Response("{}", { status: 200 }),
    });

    await expect(literal.send({ method: "GET", url: "http://127.0.0.1:9/x" })).resolves.toMatchObject({ status: 200 });
    expect(resolved).toBe(0);
  });
});

describe("the connection uses the address that was validated", () => {
  it("connects to the answer we checked, so a second query cannot substitute another", async () => {
    // ⚠⚠ **The half that a check alone does not buy.** Validating an answer and then letting the
    // client resolve the name again is the rebinding race with an extra step in it: the second
    // answer is the one the socket uses. So the resolver's answer is *pinned* — the connection is
    // made to that address — and this test is what says so: the name below resolves nowhere at all,
    // and the request still arrives at the server we pointed the transport's answer at.
    const server: Server = createServer((incoming, outgoing) => {
      outgoing.writeHead(200, { "content-type": "application/json", "x-host": String(incoming.headers.host) });
      outgoing.end(JSON.stringify({ arrived: incoming.url }));
    });
    const { port } = await listenOnEphemeralPort(server, "the address-pinning test's server");
    try {
      const transport = new FetchHttpTransport({
        allowedHosts: [`unresolvable.invalid:${port}`],
        authorize: (request) => request,
        // A real DNS query for this name answers nothing at all; the connection is made because
        // *this* is what the transport pinned it to.
        resolveImpl: async () => [anAddress("127.0.0.1")],
        permittedAddresses: ["127.0.0.1"],
      });

      const response = await transport.send({ method: "GET", url: `http://unresolvable.invalid:${port}/pinned` });

      expect(response.json()).toEqual({ arrived: "/pinned" });
      // The name is still what the provider is told it is: pinning is about the socket's address
      // and not about the request's identity — a TLS certificate and a virtual host both depend on
      // the name surviving.
      expect(response.headers["x-host"]).toBe(`unresolvable.invalid:${port}`);
    } finally {
      await new Promise<void>((done) => server.close(() => done()));
    }
  });

  it("dials a name that resolves inside OUTBOUND_GUARD_ALLOW, and refuses one that does not", async () => {
    const server: Server = createServer((_incoming, outgoing) => outgoing.end("{}"));
    const { port } = await listenOnEphemeralPort(server, "the allowlist test's server");
    try {
      const admitsLoopback = (address: string) => address === "127.0.0.1";
      const via = (address: string, admitsAddress: (a: string) => boolean) =>
        new FetchHttpTransport({
          allowedHosts: [`metabase.example.com:${port}`],
          authorize: (request) => request,
          resolveImpl: async () => [anAddress(address)],
          admitsAddress,
        }).send({ method: "GET", url: `http://metabase.example.com:${port}/` });

      expect((await via("127.0.0.1", admitsLoopback)).status).toBe(200);
      await expect(via("127.0.0.1", () => false)).rejects.toThrow();
    } finally {
      await new Promise<void>((done) => server.close(() => done()));
    }
  });

  it("resolves names with the system resolver by default, which is the production path", async () => {
    // Not a network test: `localhost` is answered from the machine's own hosts file. What is
    // asserted is that the default resolver is a real one and answers the shape the policy reads.
    const answers = await systemAddressResolver("localhost");

    expect(answers.length).toBeGreaterThan(0);
    expect(answers.every((answer) => answer.family === 4 || answer.family === 6)).toBe(true);
    expect(answers.every((answer) => refusedAddressReason(answer.address) !== undefined)).toBe(true);
  });
});

describe("what a connect asked for is still honoured", () => {
  // ⚠ **The pin took a decision away from `net.connect`.** Its own lookup was handed `family` and
  // `hints` and filtered by them; ours answers from a list resolved a moment earlier, so unless it
  // filters too, a connect that asked for IPv4 is handed an IPv6 address and dials it — on a
  // dual-stack provider read from an IPv4-only host, that is every request failing rather than one
  // falling back. `ADDRCONFIG` is the other half and is asked for at resolution time
  // [`systemAddressResolver`].
  const mixed = [
    { address: "203.0.113.9", family: 4 as const },
    { address: "2606:2800:220:1::1", family: 6 as const },
    { address: "203.0.113.10", family: 4 as const },
  ];

  it("answers a family-4 lookup with v4 answers only, in the resolver's own order", () => {
    expect(answersForLookup(mixed, { family: 4 })).toEqual([
      { address: "203.0.113.9", family: 4 },
      { address: "203.0.113.10", family: 4 },
    ]);
  });

  it("answers a family-6 lookup with v6 answers only", () => {
    expect(answersForLookup(mixed, { family: 6 })).toEqual([{ address: "2606:2800:220:1::1", family: 6 }]);
  });

  it("answers everything when the connect stated no family, which is the ordinary case", () => {
    expect(answersForLookup(mixed, {})).toEqual(mixed);
    expect(answersForLookup(mixed, { family: 0 })).toEqual(mixed);
  });

  it("refuses rather than substituting a family the connect did not ask for", async () => {
    // A v4-only answer and a connect that wants v6: the honest answer is *nothing*, and a lookup
    // that answered nothing would be a connection to whatever DNS said next — so it is an error.
    expect(answersForLookup([{ address: "203.0.113.9", family: 4 }], { family: 6 })).toEqual([]);
  });
});

describe("the permitted-address door is a test's and never a Source's", () => {
  it("is named nowhere under src/, so no deployed transport can open it", () => {
    // ⚠ `permittedAddresses` exists because a fake provider listens on `127.0.0.1` and a test that
    // could not reach one would be a test of nothing. It is exactly the kind of option that ends up
    // in production by copy-paste, so the tree is read rather than trusted [the repository's other
    // invariant tests do the same].
    const root = resolve(dirname(fileURLToPath(import.meta.url)), "../src");
    // ⚠ The exact file, not `endsWith("transport.ts")`. That suffix also matches
    // `budgeted-transport.ts` — the one class that wraps this one and therefore the likeliest place
    // the option would be forwarded from — and every `*-transport.ts` written after today.
    const declaredIn = resolve(root, "modules/ingestion/transport.ts");
    const named: string[] = [];

    const walk = (directory: string): void => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) {
          walk(path);
          continue;
        }
        if (!entry.name.endsWith(".ts")) continue;
        // The declaration itself, and the comment beside it that sends a reader here.
        if (path === declaredIn) continue;
        if (readFileSync(path, "utf8").includes("permittedAddresses")) named.push(path);
      }
    };
    walk(root);

    expect(named).toEqual([]);
  });
});
