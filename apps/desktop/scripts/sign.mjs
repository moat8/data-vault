import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Signing with a Developer ID Application certificate from the login keychain.
 *
 * The signing itself is electron-builder's job. Deep-signing an Electron bundle is not a
 * matter of walking it and calling `codesign`: helpers need different entitlements from the
 * app, frameworks must be sealed after their contents, and getting the order wrong produces
 * a bundle that only fails at the very end. electron-builder does all of that, and it works
 * as soon as an identity exists — its early return on "no identity found" was the whole
 * reason the previous cloud-signing detour existed.
 *
 * What lives here is everything electron-builder does *not* answer: whether the signature it
 * produced is actually distributable. Those checks read the artifact back and are cheap;
 * the failures they replace cost minutes of waiting on Apple.
 *
 * ## Why not a cloud-managed certificate
 *
 * Attempted and abandoned — see `guides/client-releases.md`. A cloud-managed
 * Developer ID keeps its private key on Apple's servers, which sounds ideal, but nothing
 * outside Xcode's own archive workflow can use one: `codesign` reads the local keychain
 * only, and `xcsigningtool` — the binary Xcode drives — authenticates with an App Store
 * Connect key, which Apple never grants access to managed certificates. Verified on a live
 * account: the certificate signs fine from Xcode and is invisible to every key-authenticated
 * path.
 */

/** The name electron-builder should sign with, or `null` to build unsigned. */
export function signingIdentity(env = process.env) {
  return env["MOAT8_SIGN_IDENTITY"] ?? null;
}

/**
 * Verify a freshly signed bundle. Ordered cheapest-first, so the common mistakes surface
 * before the slow ones.
 */
export function verifySignature(appPath) {
  assertSealed(appPath);
  assertHardenedRuntime(appPath);
  assertNoRestrictedEntitlements(appPath);
  assertSecureTimestamp(appPath);
  reportSigningCertificate(appPath);
}

/**
 * A restricted entitlement is one AMFI expects a provisioning profile to authorise —
 * `keychain-access-groups`, `application-identifier`, anything under `com.apple.developer.*`.
 * A Developer ID app carries no profile, so any of these makes the *signature fail
 * validation at launch*: the app installs, passes Gatekeeper, and then dies with a
 * RunningBoard spawn error (POSIX 163) that names nothing. `codesign --verify` says the
 * signature is intact; only AMFI, at spawn, objects. An empty `<array/>` still counts.
 *
 * Everything under `com.apple.security.*` is safe — those are hardened-runtime exceptions
 * and the sandbox, not provisioning-gated.
 */
export function assertNoRestrictedEntitlements(appPath) {
  const restricted = embeddedEntitlementKeys(appPath).filter((key) => !key.startsWith("com.apple.security."));
  if (restricted.length === 0) return;

  throw new Error(
    `${path.basename(appPath)} carries entitlements that need a provisioning profile it does not have:\n` +
      restricted.map((key) => `    ${key}\n`).join("") +
      "A Developer ID app cannot use these. It would install and pass Gatekeeper, then fail\n" +
      "to launch with a RunningBoard spawn error. Remove them from build/entitlements.mac.plist.",
  );
}

/** The entitlement keys embedded in the main executable's signature. */
function embeddedEntitlementKeys(appPath) {
  const executable = mainExecutable(appPath);
  const result = spawnSync("codesign", ["--display", "--entitlements", "-", "--xml", executable], {
    encoding: "utf8",
  });
  if (result.status !== 0 || !result.stdout.trim()) return [];

  const plist = spawnSync("plutil", ["-convert", "json", "-o", "-", "-"], {
    input: result.stdout,
    encoding: "utf8",
  });
  if (plist.status !== 0) return [];

  try {
    return Object.keys(JSON.parse(plist.stdout));
  } catch {
    return [];
  }
}

/** `Contents/MacOS/<name>` — the binary launchd actually spawns. */
function mainExecutable(appPath) {
  const info = spawnSync(
    "/usr/libexec/PlistBuddy",
    ["-c", "Print :CFBundleExecutable", path.join(appPath, "Contents/Info.plist")],
    { encoding: "utf8" },
  );
  const name = info.status === 0 ? info.stdout.trim() : path.basename(appPath, ".app");
  return path.join(appPath, "Contents/MacOS", name);
}

/** The signature covers the bundle and everything nested inside it, intact. */
export function assertSealed(appPath) {
  const result = spawnSync("codesign", ["--verify", "--deep", "--strict", appPath], { encoding: "utf8" });
  if (result.status === 0) return;

  throw new Error(
    `codesign rejects ${path.basename(appPath)}: ${(result.stderr ?? "").trim()}\n` +
      "The bundle was signed, but not validly — most often because something inside it was\n" +
      "modified after signing.",
  );
}

/**
 * The hardened runtime is mandatory for notarization and is a property of the signature
 * rather than of the bundle. electron-builder applies it from `hardenedRuntime: true`, but a
 * config change is one line away from silently dropping it.
 */
export function assertHardenedRuntime(appPath) {
  const flags = codeDirectoryFlags(displayReport(appPath));
  if (flags.includes("runtime")) return;

  throw new Error(
    `${path.basename(appPath)} is signed without the hardened runtime (flags=${flags || "none"}).\n` +
      "Apple will refuse to notarize it. Check `hardenedRuntime: true` in electron-builder.yml.",
  );
}

/**
 * Without a secure timestamp a signature is trusted only while its certificate is valid — so
 * every copy already in users' hands would stop launching the day the certificate expires.
 * With one, Gatekeeper asks whether the certificate was valid *at signing time*, and the
 * build keeps working indefinitely.
 */
export function assertSecureTimestamp(appPath) {
  const report = displayReport(appPath);
  const timestamp = secureTimestamp(report);
  if (timestamp) {
    process.stdout.write(`  • timestamp       ${timestamp}\n`);
    return;
  }

  throw new Error(
    `${path.basename(appPath)} is signed without a secure timestamp.\n` +
      "Apple will refuse to notarize it, and every copy would stop launching when the\n" +
      "signing certificate expires. Signing needs network access to Apple's timestamp server.",
  );
}

/** Which certificate signed, and how long it has left — read out of the signature itself. */
export function reportSigningCertificate(appPath) {
  let certificate;
  try {
    certificate = signingCertificate(appPath);
  } catch {
    return; // Informational only; the checks that matter have already run.
  }

  const days = certificate.expires ? Math.round((certificate.expires.getTime() - Date.now()) / 86_400_000) : null;
  process.stdout.write(
    `  • certificate     ${certificate.name ?? certificate.serial ?? "?"}` +
      (days === null ? "\n" : `, expires in ${days} days\n`),
  );
  if (days !== null && days < 45) {
    process.stdout.write("                    Renew it before it lapses — you cannot sign anything new after that.\n");
  }
}

/** The certificate a bundle was signed with, extracted from the signature's own chain. */
export function signingCertificate(appPath) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "moat8-cert-"));
  try {
    // `--extract-certificates` writes `<prefix>0`, `<prefix>1`, … into the *working*
    // directory; 0 is the leaf.
    const extract = spawnSync("codesign", ["--display", "--extract-certificates=cert", appPath], {
      cwd: dir,
      encoding: "utf8",
    });
    if (extract.status !== 0) throw new Error((extract.stderr ?? "").trim());

    const read = spawnSync(
      "openssl",
      ["x509", "-inform", "DER", "-in", path.join(dir, "cert0"), "-noout", "-serial", "-enddate", "-subject"],
      { encoding: "utf8" },
    );
    if (read.status !== 0) throw new Error((read.stderr ?? "").trim());

    const notAfter = /notAfter=(.+)/.exec(read.stdout)?.[1]?.trim() ?? null;
    return {
      // Apple writes serials without a leading zero; match that.
      serial: /serial=([0-9A-Fa-f]+)/.exec(read.stdout)?.[1]?.replace(/^0+/, "") ?? null,
      name: /CN\s*=\s*([^,/\n]+)/.exec(read.stdout)?.[1]?.trim() ?? null,
      expires: notAfter ? new Date(notAfter) : null,
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The same identity, spelled the way electron-builder demands.
 *
 * `security` reports the full common name; electron-builder rejects it — *"Please remove
 * prefix 'Developer ID Application:' from the specified name"* — because it prepends the
 * certificate type itself when searching the keychain.
 */
export function builderIdentity(commonName) {
  return commonName.replace(/^Developer ID Application:\s*/, "");
}

/** Developer ID identities in the login keychain, as `security` reports them. */
export function developerIdIdentities() {
  const result = spawnSync("security", ["find-identity", "-v", "-p", "codesigning"], { encoding: "utf8" });
  if (result.status !== 0) return [];

  return [...(result.stdout ?? "").matchAll(/"([^"]+)"/g)]
    .map((match) => match[1])
    .filter((name) => name.startsWith("Developer ID Application"));
}

/** The `flags=0x10000(runtime)` field of a `codesign --display` report, as bare text. */
export function codeDirectoryFlags(report) {
  return /^CodeDirectory\b.*?\bflags=(\S+)/m.exec(report)?.[1] ?? "";
}

/**
 * A *secure* timestamp — Apple's countersignature, reported as `Timestamp=`. Not to be
 * confused with `Signed Time=`, which is only the signing machine's clock and proves nothing.
 */
export function secureTimestamp(report) {
  return /^Timestamp=(.+)$/m.exec(report)?.[1]?.trim() ?? null;
}

/** `codesign --display` reports on stderr, not stdout — read both or see nothing. */
function displayReport(appPath) {
  const result = spawnSync("codesign", ["--display", "--verbose=4", appPath], { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`cannot read the signature of ${appPath}: ${(result.stderr ?? "").trim()}`);
  }
  return `${result.stdout ?? ""}${result.stderr ?? ""}`;
}
