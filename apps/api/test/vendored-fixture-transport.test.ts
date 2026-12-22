import { expect, it, vi } from "vitest";
import { DestinationNotAllowed, FetchHttpTransport } from "../src/modules/ingestion/transport.js";
import { toLoopback } from "./support/vendored-under-test.js";

it("redirects the sealed fixture origin while still refusing a different scheme, port or tenant", async () => {
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response("{}", { headers: { "content-type": "application/json" } }));
  const FakeTransport = toLoopback(FetchHttpTransport, "fixture.freshdesk.com", { host: "127.0.0.1:12345" });
  const controller = new AbortController();
  const transport = new FakeTransport({ allowedHosts: ["fixture.freshdesk.com"], allowedOrigin: "https://fixture.freshdesk.com",
    validateLiteralAddress: true, authorize: (request) => request, fetchImpl });
  try {
    await transport.send({ method: "GET", url: "https://fixture.freshdesk.com/api/v2/agents/me", signal: controller.signal });
    expect(fetchImpl.mock.calls[0]?.[0]).toBe("http://127.0.0.1:12345/api/v2/agents/me");
    for (const origin of ["http://fixture.freshdesk.com", "https://fixture.freshdesk.com:8443", "https://foreign.freshdesk.com"]) {
      await expect(transport.send({ method: "GET", url: `${origin}/api/v2/agents/me` })).rejects.toBeInstanceOf(DestinationNotAllowed);
    }
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  } finally { controller.abort(); }
});
