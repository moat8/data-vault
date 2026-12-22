import { describe, expect, it } from "vitest";
import { compensateUnstartedConnect } from "../src/modules/connections/connect.service.js";

/**
 * **`POST /connections` writes the Connection row before it mints the flow**, because the `state`
 * record's whole job is to name a Connection that exists. So a failure inside
 * `OauthFlowService.begin` has to be compensated, and the compensation was `.catch(() => false)`.
 *
 * ⚠ **A swallowed compensation leaves exactly the row it existed to remove**: a Connection in
 * `connecting` with no `oauth_states` record — which is invisible to the sweep *forever*, because
 * the sweep walks `oauth_states` and there is nothing there pointing at it. The user sees a
 * permanently half-connected Source and no button repairs it.
 *
 * A free function so that the swallow has something to point a test at; it was invisible precisely
 * because it did not.
 */

function aLogger(): { readonly lines: string[]; error(message: string): void } {
  const lines: string[] = [];
  return { lines, error: (message: string) => void lines.push(message) };
}

const CAUSE = new Error("the cipher had no key");

describe("compensateUnstartedConnect", () => {
  it("rethrows the original cause when the row was removed cleanly", async () => {
    const logger = aLogger();

    await expect(
      compensateUnstartedConnect({
        logger,
        remove: async () => true,
        connectionId: "c-1",
        cause: CAUSE,
      }),
    ).rejects.toBe(CAUSE);
    expect(logger.lines).toEqual([]);
  });

  it("reports the compensation's own failure, and still rethrows the original cause", async () => {
    // ⚠ The failure is a **second** fact, not a replacement for the first: the caller still learns
    // why the connect failed, and an operator learns that a row was stranded and where.
    const logger = aLogger();

    await expect(
      compensateUnstartedConnect({
        logger,
        remove: async () => {
          throw new Error("the pool is gone");
        },
        connectionId: "c-2",
        cause: CAUSE,
      }),
    ).rejects.toBe(CAUSE);

    expect(logger.lines).toHaveLength(1);
    expect(logger.lines[0]).toContain("c-2");
    expect(logger.lines[0]).toContain("no sweep will ever find it");
  });

  it("reports a compensation that removed nothing, which is the same stranded row", async () => {
    const logger = aLogger();

    await expect(
      compensateUnstartedConnect({ logger, remove: async () => false, connectionId: "c-3", cause: CAUSE }),
    ).rejects.toBe(CAUSE);

    expect(logger.lines[0]).toContain("c-3");
  });
});
