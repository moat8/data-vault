import {
  DEVICE_API_BASE_PATH,
  MAX_INSTRUCTIONS_BODY_BYTES,
  instructionsSnapshotSchema,
  errorEnvelopeSchema,
  manifestPageSchema,
  prepareResponseSchema,
  pulseResponseSchema,
  rateLimitedDetailsSchema,
  redeemResponseSchema,
} from "@moat8/contract";
import { AccountAccessSuspendedError, BackendError, DeviceCleanupRequiredError, EnrollmentError, FatalBackendError } from "../errors.js";
import { silentSink } from "../runtime.js";
import type {
  ClientInfo,
  InstructionsSnapshot,
  DownloadResult,
  ManifestPage,
  PrepareReport,
  PulseResult,
} from "../types.js";
import { type HttpClientOptions, clampSeconds, createHttpClient, singleChunk } from "./http.js";
import type { CallOptions, ConnectOptions, EnrollResult, VaultBackend, VaultBackendFactory } from "./port.js";

/**
 * `Moat8V1Backend` — the adapter for `apps/api`.
 *
 * It is small, and the reason it is small is the point: the port was shaped by this server, so
 * there is almost nothing to translate. `snake_case` becomes camelCase and that is most of the
 * file — `packages/contract` parses the wire strictly, so a field this adapter reads is a field the
 * server is known to send.
 *
 * What it does own is **the meaning of a status**, which is where this server differs from the
 * prototype in ways no field name shows:
 *
 * | Status | On the prototype | Here |
 * |---|---|---|
 * | `410` | the Buffer has no bytes | never sent |
 * | `503` on a download | a transient fault to retry | **the Buffer has no bytes** — an answer, retried never |
 * | `413` | — | permanent: this server will not deliver the file |
 * | `404` on a download | the file is not in the Manifest | the same, and reported to `prepare` |
 *
 * The `503` row is the trap. `503` is retryable everywhere else in this client, and a Buffer miss
 * is the *normal* case for a system that stores nothing, so retrying it would make
 * every miss cost six exponential backoffs honouring a `Retry-After` measured in minutes. It is
 * listed as a passthrough status, which the transport checks **before** it decides to retry.
 *
 * Two statuses go the other way and end the conversation rather than pacing it — `426` with
 * `client_too_old`, and `401` — and both arrive as a `FatalBackendError` so the pulse loop
 * **stops** instead of settling into a silent backoff. See {@link guarded}.
 */

/** The pulse interval assumed if this server ever answers without naming one. */
export const DEFAULT_PULSE_INTERVAL_SECONDS = 45;

export type Moat8V1Options = HttpClientOptions;

export function createMoat8V1Backend(options: Moat8V1Options = {}): VaultBackendFactory {
  const { request: rawRequest, requestJson: rawRequestJson } = createHttpClient(options);

  return {
    /**
     * **`POST /api/device/redeem`** — one of the three unauthenticated writes, because the Setup code *is*
     * the credential and the Device being enrolled has no other.
     *
     * `device_name` is required and is the client's own name: it is what a person sees in their
     * Device list when deciding which one to revoke, so "this laptop" has to arrive from the
     * install that knows it, not be invented by the server.
     */
    async enroll(setupCode: string, client: ClientInfo): Promise<EnrollResult> {
      const code = setupCode.trim();
      if (!code) throw new EnrollmentError("a Setup code is required");

      let status: number;
      let body: unknown;
      try {
        ({ status, body } = await rawRequestJson({
          method: "POST",
          path: `${DEVICE_API_BASE_PATH}/redeem`,
          body: { code, device_name: client.name },
          client,
          // **`429` is an answer here, not a transient fault**, and this is the seam
          // `passthroughStatuses` exists for — the same one a download's `503` uses, and for the
          // same reason. Left to the transport, a throttled enrollment would be retried six times
          // with a `Retry-After` honoured up to two minutes: a person who typed a code would watch
          // a terminal do nothing for several minutes, and each of those attempts would be one more
          // knock on the door that was already closed. Handed back, it becomes a sentence.
          passthroughStatuses: [429],
        }));
      } catch (error) {
        // The floor covers redeem as well  — the earliest moment to say "update first".
        const tooOld = error instanceof BackendError ? clientTooOld(error) : null;
        if (tooOld) throw tooOld;
        // `401` for an unknown, an expired and an already-redeemed code alike — deliberately
        // indistinguishable on an unauthenticated endpoint, so the client cannot become an oracle
        // for whether a code exists either.
        if (error instanceof BackendError && (error.status === 401 || error.status === 400)) {
          throw new EnrollmentError(
            "that Setup code was not accepted — it may be mistyped, expired, or already used. Create a new one in the dashboard.",
            { cause: error },
          );
        }
        throw error;
      }

      // Deliberately a different sentence from the one above, and the difference is the whole point
      // of `rate_limited` being its own code: nothing about the Setup code is wrong, so telling
      // somebody to go and mint another one would be advice that costs them a trip to the dashboard
      // and does not help.
      if (status === 429) {
        throw new EnrollmentError(
          `too many enrollment attempts against this server just now. ${waitAdvice(body)} The Setup code is still good.`,
        );
      }

      const parsed = redeemResponseSchema.safeParse(body);
      if (!parsed.success) {
        throw new EnrollmentError("the server's enrollment response was not understood");
      }
      return { deviceToken: parsed.data.access_token, vaultId: parsed.data.vault_id };
    },

    connect({ token, client, onEvent, baseUrl }: ConnectOptions): VaultBackend {
      // Closed over once here, so every call below reports its retries against this Vault.
      const emit = onEvent ?? silentSink;
      // Every authenticated call goes through these two, so the two refusals a retry cannot fix
      // are recognised in one place rather than remembered at six call sites. `enroll` above is
      // deliberately *not* wrapped: its `401` is a bad Setup code, not a dead Device.
      const request = guarded(rawRequest, baseUrl);
      const requestJson = guarded(rawRequestJson, baseUrl);

      return {
        /**
         * **`POST /api/device/pulse`** — no `{vaultId}` in the path, on this route or any other. The Vault
         * comes from the token and from nowhere else, which is why this adapter never
         * touches the `vaultId` it was connected with.
         */
        async pulse({ manifestVersion, lastSync }, { signal } = {}): Promise<PulseResult> {
          const { status, body } = await requestJson({
            method: "POST",
            path: `${DEVICE_API_BASE_PATH}/pulse`,
            body: {
              manifest_version: manifestVersion,
              platform: client.platform,
              version: client.version,
              // Omitted when there is nothing to report, rather than sent as nulls: the server
              // tells "no report" from "a report of zero", and so must the wire [T6].
              ...(lastSync
                ? {
                    last_sync: {
                      manifest_version: lastSync.manifestVersion,
                      listed: lastSync.listed,
                      written: lastSync.written,
                      present: lastSync.present,
                      missing: lastSync.missing,
                      failed: lastSync.failed,
                      too_large: lastSync.tooLarge,
                      finished_at: lastSync.finishedAt,
                    },
                  }
                : {}),
            },
            token,
            client,
            onEvent: emit,
            signal,
          });

          const parsed = pulseResponseSchema.safeParse(body);
          if (!parsed.success) {
            throw new BackendError("the server's pulse response was not understood", {
              status,
              retryable: false,
            });
          }
          const wire = parsed.data;
          return {
            // There is no fallback branch here and there must not be one. This server has the
            // endpoint; a `404` from it is a wrong URL or a middlebox, not a server that predates
            // the pulse, and quietly degrading to a five-minute timer would hide that.
            supported: true,
            status: wire.status,
            ...(wire.instructions_version === undefined ? {} : { instructionsVersion: wire.instructions_version }),
            manifestVersion: wire.manifest_version,
            refresh: {
              state: wire.refresh.state,
              reused: wire.refresh.reused,
              lastRefreshAt: wire.refresh.last_refresh_at,
            },
            pulseIntervalSeconds: clampSeconds(
              wire.pulse_interval_seconds,
              DEFAULT_PULSE_INTERVAL_SECONDS,
              { min: 5, max: 3600 },
            ),
            retryAfterSeconds:
              wire.retry_after_seconds === null
                ? null
                : clampSeconds(wire.retry_after_seconds, 0, { min: 0, max: 600 }),
          };
        },

        async fetchInstructions({ signal }: CallOptions = {}): Promise<InstructionsSnapshot> {
          const { status, response } = await request({
            path: `${DEVICE_API_BASE_PATH}/instructions`, token, client, onEvent: emit, signal,
            // A guide can wait for the next tick; transport backoff must not delay provider Sync.
            maxRetries: 0,
          });
          const reader = response.body?.getReader();
          if (!reader) throw new BackendError("the server's instructions response was empty", { status });
          let bytes = 0;
          let text = "";
          const decoder = new TextDecoder("utf-8", { fatal: true });
          try {
            while (true) {
              signal?.throwIfAborted();
              const chunk = await reader.read();
              if (chunk.done) break;
              bytes += chunk.value.byteLength;
              if (bytes > MAX_INSTRUCTIONS_BODY_BYTES) throw new Error("instruction snapshot is too large");
              text += decoder.decode(chunk.value, { stream: true });
            }
            text += decoder.decode();
            signal?.throwIfAborted();
            const parsed = instructionsSnapshotSchema.safeParse(JSON.parse(text) as unknown);
            if (!parsed.success) throw new Error("invalid instruction snapshot");
            return parsed.data;
          } catch (error) {
            await reader.cancel().catch(() => undefined);
            signal?.throwIfAborted();
            throw new BackendError("the server's instructions response was not understood", { status, cause: error });
          } finally {
            reader.releaseLock();
          }
        },

        /** **`GET /api/device/manifest`** — cursor only, and no page size asked for. */
        async fetchManifest({ cursor }, { signal } = {}): Promise<ManifestPage> {
          const { status, body } = await requestJson({
            path: `${DEVICE_API_BASE_PATH}/manifest`,
            query: { cursor },
            token,
            client,
            onEvent: emit,
            signal,
          });

          const parsed = manifestPageSchema.safeParse(body);
          if (!parsed.success) {
            throw new BackendError("the server's manifest response was not understood", {
              status,
              retryable: false,
            });
          }
          return {
            items: parsed.data.items.map((line) => ({
              path: line.path,
              contentHash: line.content_hash,
              sizeBytes: line.size_bytes,
              kind: line.kind,
            })),
            nextCursor: parsed.data.next_cursor,
            manifestVersion: parsed.data.manifest_version,
          };
        },

        /**
         * **`POST /api/device/prepare`** — the paths a pass could not fetch, sent as facts, answered per
         * path. There is no policy in this method at all, which is the whole of what
         * changed: the granularity of the read that follows is the server's decision.
         */
        async prepare({ paths }, { signal } = {}): Promise<PrepareReport> {
          const { status, body } = await requestJson({
            method: "POST",
            path: `${DEVICE_API_BASE_PATH}/prepare`,
            body: { paths },
            token,
            client,
            onEvent: emit,
            signal,
          });

          const parsed = prepareResponseSchema.safeParse(body);
          if (!parsed.success) {
            throw new BackendError("the server's prepare response was not understood", {
              status,
              retryable: false,
            });
          }
          return {
            results: parsed.data.results.map((result) => ({
              path: result.path,
              outcome: result.outcome,
              retryAfterSeconds: result.retry_after_seconds ?? null,
              // Present on `unretrievable` only. Carried through as the verdict the server chose —
              // the Source's own sentence is deliberately not on this wire.
              ...(result.unretrievable_reason === undefined ? {} : { unretrievableReason: result.unretrievable_reason }),
            })),
            retryAfterSeconds: parsed.data.retry_after_seconds,
          };
        },

        /**
         * **`GET /api/device/files/download?path=…`** — the one route that serves bytes.
         *
         * The signal goes to `fetch` itself, so it governs the streamed body as well as the
         * request: a server that stops sending mid-file is cut off the moment the caller stops,
         * rather than whenever it closes the socket.
         */
        async downloadFile(path: string, { signal }: CallOptions = {}): Promise<DownloadResult> {
          const { status, response } = await request({
            path: `${DEVICE_API_BASE_PATH}/files/download`,
            query: { path },
            token,
            client,
            onEvent: emit,
            signal,
            // The three answers this route gives that are not bytes. Listing them here is what
            // stops the transport treating the `503` as a fault and retrying it six times.
            passthroughStatuses: [404, 413, 503],
          });

          // The three answers below read their body and swallow what that read throws — an abort
          // among it. A stop that landed meanwhile still comes back as a stop, not as a file the
          // pass would count as missing, gone or too large.
          if (status === 503) {
            await response.arrayBuffer().catch(() => undefined);
            signal?.throwIfAborted();
            // `Retry-After` is deliberately ignored: it paces one file, and the Device defers the
            // whole sync on the interval `prepare` names for the pass.
            return { outcome: "missing" };
          }
          if (status === 404) {
            await response.arrayBuffer().catch(() => undefined);
            signal?.throwIfAborted();
            return { outcome: "gone" };
          }
          if (status === 413) {
            const limitBytes = await limitBytesOf(response);
            signal?.throwIfAborted();
            return { outcome: "too-large", limitBytes };
          }

          if (!response.body) {
            // No streaming body (some fetch shims) — fall back to a buffered read.
            const buffer = new Uint8Array(await response.arrayBuffer());
            return { outcome: "streaming", stream: singleChunk(buffer), contentLength: buffer.byteLength };
          }
          // This server sends no `content-length` — the body is piped, which is what makes the
          // 100 MiB cap a product number rather than a memory artefact.
          const declared = Number(response.headers.get("content-length"));
          return {
            outcome: "streaming",
            stream: response.body as unknown as AsyncIterable<Uint8Array>,
            contentLength: Number.isFinite(declared) && declared > 0 ? declared : null,
          };
        },

        /**
         * **`POST /api/device/revoke`** — this Device destroying its own credential with that
         * credential. Best effort by the port's contract, so a server that cannot be
         * reached does not stop a person disconnecting: the failure is swallowed here rather than
         * left for every call site to remember.
         */
        async revokeSelf(): Promise<void> {
          try {
            await requestJson({
              method: "POST",
              path: `${DEVICE_API_BASE_PATH}/revoke`,
              token,
              client,
              onEvent: emit,
              // One attempt. "Best effort" and "six exponential retries" are not compatible: the
              // caller is a person waiting for a Vault to disappear from a list, and the whole
              // value of this call is gone by the time a backoff would finish.
              maxRetries: 0,
            });
          } catch {
            // See the doc comment: deliberate.
          }
        },
      };
    },
  };
}

/**
 * Wrap one request function so the two refusals no retry can fix arrive as `FatalBackendError`.
 *
 * **The branch is on the envelope's code, never the bare status**. A `426` is a real
 * HTTP status with an unrelated meaning that any proxy may send, and a client that acted on the
 * number alone would let a middlebox tell a whole fleet it must reinstall. `401` needs no code:
 * there is one route family here, it is Bearer-only, and an unauthenticated answer to a request
 * that carried a Device token means that token no longer works — revoked, wrong or unknown, which
 * the wire deliberately does not distinguish.
 */
function guarded<A extends unknown[], R>(
  call: (...args: A) => Promise<R>,
  baseUrl: string,
): (...args: A) => Promise<R> {
  return async (...args: A): Promise<R> => {
    try {
      return await call(...args);
    } catch (error) {
      if (!(error instanceof BackendError)) throw error;
      if (error.status === 402 && error.code === "platform_access_required") {
        const reason = error.details?.["reason"];
        throw new AccountAccessSuspendedError(
          typeof reason === "string" ? reason : "access_required",
          new URL("/app/account", baseUrl).toString(),
          { cause: error, details: error.details },
        );
      }
      const tooOld = clientTooOld(error);
      if (tooOld) throw tooOld;
      if (error.status === 401 && error.code === "device_cleanup_required") throw new DeviceCleanupRequiredError();
      if (error.status === 401) {
        throw new FatalBackendError(
          "this Device is no longer enrolled with this server — connect the Vault again",
          { reason: "enrollment-rejected", status: error.status, code: error.code, cause: error },
        );
      }
      throw error;
    }
  };
}

/**
 * `426` **with** `client_too_old` — the version floor — as the refusal it is, or `null` for anything
 * else, a bare `426` from a middlebox included. Every Device call meets the floor, redeem among them,
 * so enrollment asks this too rather than recognising the refusal a second way.
 */
function clientTooOld(error: BackendError): FatalBackendError | null {
  if (error.status !== 426 || error.code !== "client_too_old") return null;
  const minimum = error.details?.["minimum_client_version"];
  return new FatalBackendError(
    "this version is too old for this server — update to keep syncing" +
      (typeof minimum === "string" ? ` (it needs ${minimum} or newer)` : ""),
    {
      reason: "client-too-old",
      minimumVersion: typeof minimum === "string" ? minimum : null,
      status: error.status,
      code: error.code,
      cause: error,
    },
  );
}

/**
 * The server's own limit, out of the error envelope's `details`, for the line a person reads.
 *
 * Read defensively: this is a message, not a decision — nothing branches on the number, and a
 * refusal with no details is still a refusal.
 */
async function limitBytesOf(response: Response): Promise<number | null> {
  try {
    const body = (await response.json()) as { details?: { limit_bytes?: unknown } };
    const limit = body.details?.limit_bytes;
    return typeof limit === "number" && Number.isFinite(limit) ? limit : null;
  } catch {
    return null;
  }
}

/**
 * *Wait 40 seconds and try again* when the server named a number, and a sentence that promises
 * nothing when it did not.
 *
 * The number is read from the envelope's declared `details`  rather than from the
 * `Retry-After` header, because a passthrough hands back the parsed body and not the response — and
 * because a middlebox may rewrite a header on the way here while nothing rewrites a JSON field.
 * An envelope this client cannot parse is not an error worth raising over: the refusal is already
 * understood, and only the advice is missing.
 */
function waitAdvice(body: unknown): string {
  const envelope = errorEnvelopeSchema.safeParse(body);
  const details = envelope.success ? rateLimitedDetailsSchema.safeParse(envelope.data.details) : undefined;
  if (!details?.success) return "Wait a moment and try again.";
  const seconds = details.data.retry_after_seconds;
  return `Wait ${seconds} second${seconds === 1 ? "" : "s"} and try again.`;
}
