import http from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A stand-in for **`apps/api`'s Device API** — enough of it to drive the CLI end to end over real
 * HTTP, so these tests cover the adapter, the engine and the command surface at once.
 *
 * The stub implements the Device HTTP contract independently of the client adapter so a
 * mapping mistake in the adapter shows up here. The Vault comes from the token.
 */

export interface StubOptions {
  /** Setup codes that redeem successfully, mapped to the Vault they hand out. */
  setupCodes?: Record<string, { vaultId: string; token: string }>;
  /**
   * Refuse every Device call with `426 client_too_old` and this floor. The client must stop.
   */
  minimumClientVersion?: string;
  /** What each pulse asks for as the wait until the next one; 45 unless a test needs ticks sooner. */
  pulseIntervalSeconds?: number;
  /**
   * Answer every pulse with a refresh running and `retry_after_seconds` of this, which the client
   * honours down to 1 s — under `pulseIntervalSeconds`' floor of 5, which a watch test waits on per step.
   */
  retryAfterSeconds?: number;
  beforeDownload?: () => Promise<void>;
  beforePulse?: () => Promise<void>;
  beforeRedeem?: () => Promise<void>;
  beforeRevoke?: () => Promise<void>;
}

export interface StubServer {
  url: string;
  files: Map<string, string>;
  /** Paths whose bytes have left the Delivery Buffer: `503`, not `410`. */
  purged: Set<string>;
  /** Every request, with the `x-moat8-client-version` it carried — the number the floor judges. */
  requests: Array<{ method: string; path: string; clientVersion: string | undefined; token: string | undefined }>;
  prepareCalls: number;
  /** How many Devices asked to destroy their own credential. */
  revocations: number;
  /** Raise the floor, or take it away (`null`) — the operator changing `DEVICE_MIN_CLIENT_VERSION`. */
  setMinimumClientVersion(version: string | null): void;
  /** Every Device token stops working — revoked from the dashboard: `401` on every authenticated call. */
  revokeAllDevices(): void;
  revokeDevice(token: string): void;
  setAccessSuspended(suspended: boolean): void;
  close(): Promise<void>;
}

export async function startStubServer(options: StubOptions = {}): Promise<StubServer> {
  const files = new Map<string, string>();
  const purged = new Set<string>();
  const requests: StubServer["requests"] = [];
  const state: {
    prepareCalls: number;
    revocations: number;
    minimumClientVersion: string | undefined;
    devicesRevoked: boolean;
  } = {
    prepareCalls: 0,
    revocations: 0,
    minimumClientVersion: options.minimumClientVersion,
    devicesRevoked: false,
  };

  let accessSuspended = false;
  const revoked = new Set<string>();
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const clientVersion = request.headers["x-moat8-client-version"];
    requests.push({
      method: request.method ?? "GET",
      path: url.pathname,
      clientVersion: Array.isArray(clientVersion) ? clientVersion[0] : clientVersion,
      token: request.headers.authorization?.slice(7),
    });

    const send = (status: number, body: unknown): void => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };

    // The floor is checked before anything else, including enrollment — the earliest moment to
    // tell a client it is too old is the one place it has nothing invested yet.
    if (state.minimumClientVersion) {
      send(426, {
        error: "client_too_old",
        message: "This client is too old to talk to this server",
        details: { minimum_client_version: state.minimumClientVersion },
      });
      return;
    }

    if (url.pathname === "/api/device/redeem" && request.method === "POST") {
      void readBody(request).then(async (body) => {
        await options.beforeRedeem?.();
        const issued = options.setupCodes?.[String((body as { code?: string }).code ?? "")];
        if (!issued) {
          // Unknown, expired and already-redeemed are one answer, so an unauthenticated caller
          // cannot use this endpoint as an oracle for which codes exist.
          send(401, { error: "unauthorized", message: "that code was not accepted" });
          return;
        }
        revoked.delete(issued.token);
        send(200, { access_token: issued.token, vault_id: issued.vaultId });
      });
      return;
    }

    // Everything below is Device-authenticated, and by Bearer only.
    if (!request.headers.authorization?.startsWith("Bearer ") || state.devicesRevoked || revoked.has(request.headers.authorization.slice(7))) {
      send(401, { error: "unauthorized", message: "a Device token is required" });
      return;
    }

    if (accessSuspended && url.pathname !== "/api/device/revoke") {
      send(402, { error: "platform_access_required", message: "Platform access has ended",
        details: { reason: "trial_expired", settings_path: "/app/account", retry_after_seconds: 60 } });
      return;
    }

    if (url.pathname === "/api/device/pulse" && request.method === "POST") {
      void readBody(request).then(async (body) => {
        await options.beforePulse?.();
        const known = String((body as { manifest_version?: string }).manifest_version ?? "");
        send(200, {
          status: known === manifestVersion() ? "up_to_date" : "behind",
          manifest_version: manifestVersion(),
          refresh: { state: options.retryAfterSeconds === undefined ? "idle" : "running", reused: false, last_refresh_at: null },
          pulse_interval_seconds: options.pulseIntervalSeconds ?? 45,
          retry_after_seconds: options.retryAfterSeconds ?? null,
        });
      });
      return;
    }

    if (url.pathname === "/api/device/manifest" && request.method === "GET") {
      send(200, {
        items: [...files.entries()].map(([path, content]) => ({
          path,
          content_hash: hash(content),
          size_bytes: Buffer.byteLength(content),
          kind: "note",
        })),
        next_cursor: null,
        manifest_version: manifestVersion(),
      });
      return;
    }

    if (url.pathname === "/api/device/files/download" && request.method === "GET") {
      const path = url.searchParams.get("path") ?? "";
      if (purged.has(path)) {
        // `503`, deliberately, and never `410`: the content is absent, not permanently removed,
        // and `410 Gone` is a status a client is right to stop asking about.
        send(503, { error: "content_unavailable", message: "the Buffer has no bytes for this file" });
        return;
      }
      const content = files.get(path);
      if (content === undefined) {
        send(404, { error: "not_found", message: "no such file in this Vault's Manifest" });
        return;
      }
      response.writeHead(200, {
        "content-type": "application/octet-stream",
        "x-content-type-options": "nosniff",
      });
      if (options.beforeDownload) {
        void options.beforeDownload().then(() => response.end(content));
      } else response.end(content);
      return;
    }

    if (url.pathname === "/api/device/prepare" && request.method === "POST") {
      state.prepareCalls += 1;
      void readBody(request).then((body) => {
        const paths = (body as { paths?: unknown }).paths;
        const asked = Array.isArray(paths) ? paths.map(String) : [];
        // What an addressed read of a still-present object does: the bytes come back.
        for (const path of asked) purged.delete(path);
        send(200, {
          // `retry_after_seconds` is present on `queued` and nowhere else — there is nothing to
          // wait for when the answer is "it is there" or "it never will be".
          results: asked.map((path) => ({
            path,
            outcome: files.has(path) ? ("available" as const) : ("gone" as const),
          })),
          retry_after_seconds: null,
        });
      });
      return;
    }

    if (url.pathname === "/api/device/revoke" && request.method === "POST") {
      const token = request.headers.authorization.slice(7);
      void (async () => {
        await options.beforeRevoke?.();
        state.revocations += 1;
        revoked.add(token);
        send(200, { revoked: true });
      })();
      return;
    }

    send(404, { error: "not_found", message: "no such route" });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  /**
   * The reconciliation counter, as a decimal string that is never `"0"`.
   *
   * Derived from the listing rather than bumped by hand, because these tests mutate `files`
   * directly and the client's whole change poll is one equality against this number. And never
   * `"0"`: that is the *never reconciled* marker, on which the client deletes nothing at all.
   */
  function manifestVersion(): string {
    let value = 1;
    for (const [path, content] of files) {
      value = (value * 31 + Number(BigInt(`0x${hash(path + content)}`) % 1_000_003n)) % 2_147_483_647;
    }
    return String(value + 1);
  }

  return {
    url: `http://127.0.0.1:${port}`,
    files,
    purged,
    requests,
    get prepareCalls(): number {
      return state.prepareCalls;
    },
    get revocations(): number {
      return state.revocations;
    },
    setMinimumClientVersion: (version) => {
      state.minimumClientVersion = version ?? undefined;
    },
    setAccessSuspended: (suspended) => { accessSuspended = suspended; },
    revokeDevice: (token) => { revoked.add(token); },
    revokeAllDevices: () => {
      state.devicesRevoked = true;
    },
    // Idempotent, because "the server went away mid-run" is a case worth testing and the suite's
    // own teardown must not then fail on a second close.
    close: () =>
      new Promise<void>((resolve, reject) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

async function readBody(request: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  try {
    return text ? (JSON.parse(text) as unknown) : {};
  } catch {
    return {};
  }
}

function hash(content: string): string {
  let value = 2166136261;
  for (const byte of Buffer.from(content)) {
    value ^= byte;
    value = Math.imul(value, 16777619);
  }
  return (value >>> 0).toString(16);
}
