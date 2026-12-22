import type { INestApplicationContext } from "@nestjs/common";

export interface ShutdownHandlerOptions {
  /**
   * `worker`/`cron` open no HTTP listener and — until L3 gives them queue consumers — no other
   * handle either, so the process would otherwise exit right after boot regardless of SIGTERM:
   * a bare `process.on("SIGTERM", ...)` listener does not itself keep Node's event loop alive.
   * This holds one open interval so the process actually stays up to be signaled.
   */
  readonly keepAlive?: boolean;
}

/**
 * Closes the Nest context and exits 0 on SIGTERM. The process is killed
 * before Nest gets to tear providers down.
 */
export function installShutdownHandler(app: INestApplicationContext, options: ShutdownHandlerOptions = {}): void {
  if (options.keepAlive) {
    const keepAliveHandle = setInterval(() => {}, 1 << 30);
    // A test (or anything else) that closes the context directly, without going through
    // SIGTERM, must still release this handle — otherwise it outlives the app it was keeping
    // alive for. Closing is idempotent in Nest, so tying the clear to `close()` itself (rather
    // than only to the SIGTERM path below) covers both callers with one edit.
    const originalClose = app.close.bind(app);
    app.close = (async (...args: Parameters<typeof originalClose>) => {
      clearInterval(keepAliveHandle);
      return originalClose(...args);
    }) as typeof app.close;
  }

  process.on("SIGTERM", () => {
    app
      .close()
      .then(() => process.exit(0))
      .catch((error: unknown) => {
        console.error("error while closing on SIGTERM", error);
        process.exit(1);
      });
  });
}
