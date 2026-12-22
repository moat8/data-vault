import { createServer } from "node:net";

/**
 * Proof that a port is free: bind it. A `fetch` that fails after a close proves only that nothing
 * answered on that socket just then — a listener that was never closed but dropped a keep-alive
 * connection passes that; it cannot pass this.
 */
export async function assertPortFree(port: number, host: string): Promise<void> {
  const probe = createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(port, host, () => resolve());
  });
  await new Promise<void>((resolve) => probe.close(() => resolve()));
}
