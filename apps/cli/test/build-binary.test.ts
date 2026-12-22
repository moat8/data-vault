import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fsp from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { nodeRuntime } from "../scripts/binary.mjs";
import { exists } from "./support/files.js";

/**
 * The Node runtime the CLI's binary build embeds — `nodeRuntime` in `scripts/binary.mjs` — is the one
 * nodejs.org's `SHASUMS256.txt` vouches for, and nothing else. The rest of the build pipeline is
 * exercised by a release, not here. nodejs.org is a local server serving a fake
 * `SHASUMS256.txt`.
 */

let scratch: string;
beforeEach(async () => {
  scratch = await fsp.mkdtemp(path.join(os.tmpdir(), "moat8-cli-binary-"));
});
afterEach(async () => {
  await fsp.rm(scratch, { recursive: true, force: true });
});

const sha256 = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");

/**
 * nodejs.org, as far as the build can tell: `/<version>/SHASUMS256.txt` and the tarballs it lists,
 * each tarball holding `node-<version>-<target>/bin/node` — here a shell script nothing ever runs.
 */
describe("a Node runtime for a foreign target", () => {
  const VERSION = "v99.1.2";
  const TARBALL = `node-${VERSION}-linux-x64.tar.gz`;
  const RUNTIME = "#!/bin/sh\necho 'a stand-in for node, never run'\n";

  let files: Map<string, Buffer>;
  let requests: string[];
  let server: http.Server;
  let distUrl: string;

  beforeAll(async () => {
    server = http.createServer((request, response) => {
      requests.push(request.url ?? "");
      const body = files.get(request.url ?? "");
      if (!body) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, { "content-length": body.length }).end(body);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    distUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  let tarball: Buffer;
  let cacheDir: string;
  beforeEach(async () => {
    requests = [];
    const staging = path.join(scratch, "staging");
    const bin = path.join(staging, `node-${VERSION}-linux-x64`, "bin");
    await fsp.mkdir(bin, { recursive: true });
    await fsp.writeFile(path.join(bin, "node"), RUNTIME, { mode: 0o755 });
    // A real tarball, because the build extracts the one file it needs from a real one.
    execFileSync("tar", ["-czf", path.join(scratch, TARBALL), "-C", staging, `node-${VERSION}-linux-x64`]);
    tarball = await fsp.readFile(path.join(scratch, TARBALL));
    cacheDir = path.join(scratch, "cache");
    serve({ [TARBALL]: tarball }, { [TARBALL]: sha256(tarball) });
  });

  function serve(tarballs: Record<string, Buffer>, sums: Record<string, string>): void {
    const shasums = Object.entries({ "node-other.tar.gz": "0".repeat(64), ...sums })
      .map(([file, hash]) => `${hash}  ${file}`)
      .join("\n");
    files = new Map([[`/${VERSION}/SHASUMS256.txt`, Buffer.from(`${shasums}\n`)]]);
    for (const [file, body] of Object.entries(tarballs)) files.set(`/${VERSION}/${file}`, body);
  }

  const fetchRuntime = (): Promise<string> =>
    nodeRuntime({ target: "linux-x64", version: VERSION, cacheDir, distUrl, log: () => {} });

  it("is the node binary of the tarball SHASUMS256.txt vouches for", async () => {
    const binary = await fetchRuntime();
    expect(await fsp.readFile(binary, "utf8")).toBe(RUNTIME);
  });

  it("is refused when the tarball does not match its published checksum, and leaves nothing cached", async () => {
    serve({ [TARBALL]: tarball }, { [TARBALL]: sha256("some other tarball") });
    await expect(fetchRuntime()).rejects.toThrow(/checksum/i);
    expect(await exists(path.join(cacheDir, TARBALL))).toBe(false);
    expect(await exists(path.join(cacheDir, `node-${VERSION}-linux-x64`))).toBe(false);
  });

  it("is refused when nodejs.org publishes no such tarball", async () => {
    serve({}, {});
    await expect(fetchRuntime()).rejects.toThrow(new RegExp(TARBALL.replaceAll(".", "\\.")));
  });

  it("is downloaded once, then served from the cache", async () => {
    await fetchRuntime();
    await fetchRuntime();
    expect(requests.filter((url) => url.endsWith(TARBALL))).toHaveLength(1);
  });

  it("is re-verified from the cache on every build, so a tarball changed there is refused", async () => {
    await fetchRuntime();
    await fsp.appendFile(path.join(cacheDir, TARBALL), "tampered");
    await expect(fetchRuntime()).rejects.toThrow(/checksum/i);
  });

  it("is re-extracted from the verified tarball on every build, so a binary changed there is replaced", async () => {
    const binary = await fetchRuntime();
    await fsp.writeFile(binary, "#!/bin/sh\necho edited in the cache\n");
    expect(await fsp.readFile(await fetchRuntime(), "utf8")).toBe(RUNTIME);
  });
});
