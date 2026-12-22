import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { gzipSync } from "node:zlib";
import type { Flavor } from "../../flavors.cjs";
import { renderInstaller } from "../../scripts/installer.mjs";

/**
 * A machine for the Installer to run on, made of temporary directories: a `HOME`, a directory of
 * tools that is the **whole** `PATH`, a `TMPDIR`, and a stand-in releases repo served from
 * `127.0.0.1`. The Installer is the real generated `install.sh`, run by a real POSIX shell.
 *
 * Nothing here reaches the network, the real `$HOME` or a real dotfile. The shell's `PATH` holds only
 * what the test put there — links to the host's own `curl`, `sed`, `gunzip` and the like, plus fakes
 * for `uname` and `sysctl`, so any target (Linux, a Rosetta shell) can be played on any host. The
 * "binary" is a small shell script that answers `--version`; no real artifact is ever downloaded or
 * executed.
 */

/** What the Installer calls out to, besides the downloader and the probes the test fakes. */
const TOOLS = ["mktemp", "rm", "mkdir", "chmod", "mv", "gunzip", "gzip", "cut", "sed", "tr", "grep", "cat", "id"];

/** The host's own copy of `tool`, or `null` when it has none. */
export function hostTool(tool: string): string | null {
  const found = spawnSync("/bin/sh", ["-c", `command -v ${tool}`], { encoding: "utf8" });
  const file = found.stdout.trim();
  return found.status === 0 && file.startsWith("/") ? file : null;
}

/**
 * The POSIX shells on this host to run the Installer under, each as the command line that starts
 * it, strictest first: dash where there is one (Debian's and Ubuntu's `/bin/sh`), then `/bin/sh`
 * (bash in POSIX mode on macOS), then bash told to be POSIX.
 */
export function hostShells(): string[][] {
  const dash = ["/bin/dash", "/usr/bin/dash"].find((shell) => fs.existsSync(shell));
  return [...(dash ? [[dash]] : []), ["/bin/sh"], ...(fs.existsSync("/bin/bash") ? [["/bin/bash", "--posix"]] : [])];
}

export interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface Published {
  version: string;
  /** What each target's executable says to `--version`, and how it exits. */
  binary?: (target: string) => string;
  /** Overrides of the Feed as published. */
  feed?: (feed: Feed) => unknown;
  /** Serve this Release's Feed at the latest-Release address too. Default: yes. */
  latest?: boolean;
}

export interface Feed {
  schemaVersion: number;
  version: string;
  artifacts: Record<string, { url: string; sha256: string; size: number }>;
}

export const ALL_TARGETS = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"];

export interface Machine {
  home: string;
  /** The directory the Installer defaults to: `$HOME/.local/bin`. */
  bin: string;
  tools: string;
  tmp: string;
  /** The generated Installer, on disk. */
  installer: string;
  /** Every path the stand-in releases repo was asked for, in order. */
  requests: string[];
  origin: string;
  /** The `PATH` the Installer runs with: `tools`, and whatever a test puts before or after it. */
  path: string;
  /** Publish a Release to the stand-in repo. */
  publish(release: Published): Feed;
  /** Put a fake `name` in `tools` — a shell script body. */
  fake(name: string, body: string): void;
  /** Link the host's `tool` into `tools` (for the downloaders and digest tools a test chooses). */
  link(tool: string): void;
  /** Take `tool` off the `PATH`. */
  unlink(tool: string): void;
  /** Play `uname -s`/`uname -m`, and `sysctl -n hw.optional.arm64` (`null`: no `sysctl` at all). */
  target(os: string, arch: string, arm64Hardware?: string | null): void;
  /** Run the Installer; `shell` is the command line of the shell (default: the first of `hostShells`). */
  run(env?: Record<string, string>, options?: { shell?: string[] }): Promise<Run>;
  close(): Promise<void>;
}

/**
 * The fake `uname` and `sysctl`, written once per test file and linked into every machine's tools:
 * macOS scans each new executable the first time it runs, which costs a fifth of a second a file,
 * so a fresh pair per test would triple the suite's time. They answer from the environment the
 * machine runs the Installer with (`FAKE_UNAME_S`, `FAKE_UNAME_M`, `FAKE_ARM64_HARDWARE`) — names the
 * Installer never reads, only passes on to what it runs.
 */
export async function writeFakeProbes(dir: string): Promise<string> {
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(
    path.join(dir, "uname"),
    '#!/bin/sh\ncase "$1" in -s) echo "$FAKE_UNAME_S" ;; -m) echo "$FAKE_UNAME_M" ;; *) exit 1 ;; esac\n',
    { mode: 0o755 },
  );
  await fsp.writeFile(
    path.join(dir, "sysctl"),
    '#!/bin/sh\n[ "$1 $2" = "-n hw.optional.arm64" ] && [ -n "${FAKE_ARM64_HARDWARE:-}" ] || exit 1\necho "$FAKE_ARM64_HARDWARE"\n',
    { mode: 0o755 },
  );
  return dir;
}

/** The stand-in for a Release's executable: it carries its releases repo, as a real build does. */
export function standInBinary(flavor: Flavor, version: string, { exit = 0, says = `${flavor.command} ${version}` } = {}): string {
  return [
    "#!/bin/sh",
    // A real build carries its Flavor's row, and so this string — which is how the Installer tells
    // its own binary from another client's (`scripts/installer.sh`, `is_ours`).
    `# ${flavor.releasesRepo}`,
    'if [ "$1" = "--version" ]; then',
    `  printf '%s\\n' '${says}'`,
    `  exit ${exit}`,
    "fi",
    "exit 1",
    "",
  ].join("\n");
}

export const sha256 = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");

/** A machine in a fresh directory under `scratch`, which it never leaves; `probes` from `writeFakeProbes`. */
export async function startMachine(flavor: Flavor, scratch: string, probes: string): Promise<Machine> {
  const root = fs.mkdtempSync(path.join(scratch, "machine-"));
  const home = path.join(root, "home");
  const tools = path.join(root, "tools");
  const tmp = path.join(root, "tmp");
  for (const dir of [home, tools, tmp]) fs.mkdirSync(dir, { recursive: true });

  const installer = path.join(root, "install.sh");
  fs.writeFileSync(installer, renderInstaller(flavor));

  const routes = new Map<string, Buffer>();
  const requests: string[] = [];
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    requests.push(url.pathname);
    const body = routes.get(url.pathname);
    if (!body) {
      response.writeHead(404);
      response.end("Not Found");
      return;
    }
    response.writeHead(200, { "content-length": body.length });
    response.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const link = (tool: string): void => {
    const found = hostTool(tool);
    if (!found) throw new Error(`this host has no ${tool}`);
    fs.symlinkSync(found, path.join(tools, tool));
  };
  for (const tool of TOOLS) link(tool);

  const unlink = (tool: string): void => fs.rmSync(path.join(tools, tool), { force: true });
  const fake = (name: string, body: string): void => {
    unlink(name);
    fs.writeFileSync(path.join(tools, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  };
  fs.symlinkSync(path.join(probes, "uname"), path.join(tools, "uname"));
  const probeAnswers: Record<string, string> = {};

  const machine: Machine = {
    home,
    bin: path.join(home, ".local", "bin"),
    tools,
    tmp,
    installer,
    requests,
    origin,
    path: tools,
    publish({ version, binary, feed: edit, latest = true }) {
      // GitHub's own address shapes, written out here rather than derived, so a wrong URL in the
      // Installer is a 404 from this stand-in and not a mistake the test shares.
      const releases = `/${flavor.releasesRepo}/releases`;
      const artifacts: Feed["artifacts"] = {};
      for (const target of ALL_TARGETS) {
        const gz = gzipSync(binary ? binary(target) : standInBinary(flavor, version));
        const route = `${releases}/download/v${version}/${flavor.artifactStem}-${target}.gz`;
        routes.set(route, gz);
        artifacts[target] = { url: `${origin}${route}`, sha256: sha256(gz), size: gz.length };
      }
      const feed: Feed = { schemaVersion: 1, version, artifacts };
      const published = Buffer.from(`${JSON.stringify(edit ? edit(feed) : feed, null, 2)}\n`);
      routes.set(`${releases}/download/v${version}/latest.json`, published);
      if (latest) routes.set(`${releases}/latest/download/latest.json`, published);
      return feed;
    },
    fake,
    link,
    unlink,
    target(os, arch, arm64Hardware = null) {
      probeAnswers["FAKE_UNAME_S"] = os;
      probeAnswers["FAKE_UNAME_M"] = arch;
      unlink("sysctl");
      delete probeAnswers["FAKE_ARM64_HARDWARE"];
      if (arm64Hardware !== null) {
        probeAnswers["FAKE_ARM64_HARDWARE"] = arm64Hardware;
        fs.symlinkSync(path.join(probes, "sysctl"), path.join(tools, "sysctl"));
      }
    },
    run(env = {}, { shell = hostShells()[0]! } = {}) {
      const [command, ...args] = shell;
      return new Promise((resolve, reject) => {
        const child = spawn(command!, [...args, installer], {
          cwd: root,
          env: {
            HOME: home,
            PATH: machine.path,
            TMPDIR: tmp,
            MOAT8_INSTALLER_TEST_FEED_ORIGIN: origin,
            ...probeAnswers,
            ...env,
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
        child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, stdout, stderr }));
      });
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
  // Every machine starts as an Apple Silicon Mac with curl and shasum; a test says otherwise.
  machine.target("Darwin", "arm64", "1");
  machine.link("curl");
  machine.link(hostTool("shasum") ? "shasum" : "sha256sum");
  return machine;
}

/** Every file under `dir`, relative, sorted — to show that a refusal left nothing behind. */
export async function listTree(dir: string): Promise<string[]> {
  if (!fs.existsSync(dir)) return [];
  const entries = await fsp.readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => !entry.isDirectory())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)))
    .sort();
}
