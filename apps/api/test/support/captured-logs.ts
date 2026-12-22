import { vi } from "vitest";

/**
 * **Everything the server writes to stdout and stderr while `run` is in flight — its logs.** The api
 * under test runs in this process, and Nest's console logger writes straight to both streams, so this
 * is the whole of what an operator's log would hold for that stretch. For a leak check, assert that the
 * capture saw at least one line you expected, or its silence proves nothing.
 */
export async function logsDuring<T>(run: () => Promise<T>): Promise<{ result: T; logs: string }> {
  const written: string[] = [];
  const capture = (chunk: unknown): boolean => {
    written.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"));
    return true;
  };
  const out = vi.spyOn(process.stdout, "write").mockImplementation(capture);
  const err = vi.spyOn(process.stderr, "write").mockImplementation(capture);
  try {
    return { result: await run(), logs: written.join("") };
  } finally {
    out.mockRestore();
    err.mockRestore();
  }
}
