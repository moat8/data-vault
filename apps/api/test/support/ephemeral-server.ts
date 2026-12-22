import type { AddressInfo, Server } from "node:net";

/**
 * **The one way anything in this harness opens a TCP port, and it always binds `127.0.0.1`.**
 *
 * A listening socket is identified by *(address, port)*, not by port alone, and `SO_REUSEADDR` —
 * which Node sets on every listener — makes the two halves of that pair independent. Measured
 * across two processes on darwin 25.3 / Node 22:
 *
 * | first process holds | second process binds | outcome        |
 * |---------------------|----------------------|----------------|
 * | unspecified (`::`)  | unspecified          | `EADDRINUSE`   |
 * | `127.0.0.1`         | `127.0.0.1`          | `EADDRINUSE`   |
 * | unspecified         | `127.0.0.1`          | **both bind**  |
 * | `127.0.0.1`         | unspecified          | **both bind**  |
 *
 * and where both bind, a connection to `127.0.0.1:P` is delivered to the **more specific** of the
 * two. The kernel's ephemeral-port allocator likewise only refuses a port already taken *in the
 * same namespace*, so `listen(0)` and `listen(0, "127.0.0.1")` can each be handed the same number.
 *
 * That was the flake. The api under test was booted by the real `main.api.ts`, which binds the
 * unspecified address, and the fake OAuth issuers bound `127.0.0.1` — so a fake in one vitest
 * worker could hold the very port the api in another worker believed was its own, and every request
 * a test made to its own `api.baseUrl` was answered by somebody else's issuer. It read as
 * `/api/auth/google/start answered 404, expected 302` in every test of a file that passes alone. The
 * same collision against a listener that is not ours at all — macOS opens plenty on loopback —
 * produced `HTTPParserError: Response does not match the HTTP/1.1 protocol` out of `fetch`.
 *
 * **`127.0.0.1` is the end of the matrix that is safe in both directions**: two loopback binds
 * exclude each other, and a loopback bind outranks any wildcard listener that arrives later, so
 * nothing on the machine can shadow it. Hence this function takes no host — the choice cannot be
 * made anywhere else — and `sign-in.ts` sets `API_HOST=127.0.0.1` so the api under test binds the
 * same way. `test/harness-ports.test.ts` is what enforces it.
 *
 * **Rejected: making the api bind `127.0.0.1` always.** A server in a container has to accept on
 * every interface, so the production default stays the unspecified address and only the harness
 * narrows it.
 */
/** The address every listener in the suite binds — the fakes here, and the api through `API_HOST`. */
export const HARNESS_BIND_HOST = "127.0.0.1";

export interface EphemeralListener {
  readonly port: number;
  readonly url: string;
}

export async function listenOnEphemeralPort(server: Server, what: string): Promise<EphemeralListener> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, HARNESS_BIND_HOST, resolve);
  });

  const address: AddressInfo | string | null = server.address();
  if (address === null || typeof address === "string") throw new Error(`${what} did not bind a TCP port`);

  return { port: address.port, url: `http://${HARNESS_BIND_HOST}:${address.port}` };
}
