import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Notarization — Apple's own cloud service, and separate from signing.
 *
 * Driven directly with `xcrun notarytool` rather than through electron-builder's `notarize`
 * option, so that it stays a step of its own: submitting to Apple takes minutes, and a
 * release you can stop and inspect between signing and notarizing is easier to trust.
 *
 * Credentials are an App Store Connect API key: no Apple ID, no 2FA, and scoped to
 * notarization alone.
 */

/**
 * How `notarytool` should authenticate, as the arguments it wants.
 *
 * A **keychain profile** is preferred: `notarytool store-credentials` copies the App Store
 * Connect key into the keychain, where it is encrypted at rest and unlocked by the login
 * password. The `.p8` can then be deleted, which is the point — otherwise the one real
 * secret in this pipeline sits on disk in the clear for as long as the project lives.
 *
 *     xcrun notarytool store-credentials "vault-notary" \
 *         --key AuthKey_XXXXXXXXXX.p8 --key-id XXXXXXXXXX --issuer <issuer-uuid>
 *
 * The `.p8` triple still works, and is still what `asc-api.mjs` needs — a keychain profile
 * is opaque to everything except `notarytool`, so it cannot sign the JWT the App Store
 * Connect API requires.
 */
export function notarizeCredentials(env = process.env) {
  const profile = env["MOAT8_NOTARY_PROFILE"];
  if (profile) return ["--keychain-profile", profile];

  const key = env["APPLE_API_KEY"];
  const keyId = env["APPLE_API_KEY_ID"];
  const issuer = env["APPLE_API_ISSUER"];
  if (!key || !keyId || !issuer) return null;
  return ["--key", key, "--key-id", keyId, "--issuer", issuer];
}

/** Which of the two the current environment selects — for reporting, not for logic. */
export function notarizeCredentialSource(env = process.env) {
  if (env["MOAT8_NOTARY_PROFILE"]) return `keychain profile "${env["MOAT8_NOTARY_PROFILE"]}"`;
  return notarizeCredentials(env) ? "App Store Connect key file" : null;
}

/**
 * Submit an artifact, wait for Apple's verdict, then staple the ticket to it.
 *
 * Stapling is what makes the result work offline: without it, Gatekeeper has to reach
 * Apple on first launch, and a user behind a captive portal sees a damaged app.
 */
export function notarizeAndStaple(artifact) {
  const credentials = notarizeCredentials();
  if (!credentials) throw new Error("notarization needs APPLE_API_KEY, APPLE_API_KEY_ID and APPLE_API_ISSUER");

  // notarytool takes an archive, so a `.app` is zipped first. `ditto` is the only zip that
  // preserves the symlinks and extended attributes a bundle's signature depends on.
  const isBundle = artifact.endsWith(".app");
  const submission = isBundle
    ? path.join(fs.mkdtempSync(path.join(os.tmpdir(), "moat8-notarize-")), `${path.basename(artifact)}.zip`)
    : artifact;
  if (isBundle) {
    run("ditto", ["-c", "-k", "--keepParent", artifact, submission]);
  }

  process.stdout.write(`  • notarizing      ${path.basename(artifact)} (this waits on Apple)\n`);
  run("xcrun", ["notarytool", "submit", submission, ...credentials, "--wait"]);
  run("xcrun", ["stapler", "staple", artifact]);
  process.stdout.write(`  • notarized       ${path.basename(artifact)}\n`);

  if (isBundle) fs.rmSync(path.dirname(submission), { recursive: true, force: true });
}

/**
 * Submissions live on Apple's side, not in the process that made them — so a run that dies
 * mid-wait has not lost anything. `stapler` asks Apple for the ticket by the artifact's code
 * hash rather than by submission id, which means any process can collect it.
 *
 * The one thing that breaks recovery is re-signing: a rebuilt bundle has a different hash,
 * and no ticket exists for it.
 */
export function submissionHistory() {
  const credentials = notarizeCredentials();
  if (!credentials) throw new Error("needs APPLE_API_KEY, APPLE_API_KEY_ID and APPLE_API_ISSUER");

  const result = spawnSync("xcrun", ["notarytool", "history", ...credentials, "--output-format", "json"], {
    encoding: "utf8",
  });
  if (result.status !== 0) throw new Error(`notarytool history failed: ${(result.stderr ?? "").trim()}`);

  return JSON.parse(result.stdout).history ?? [];
}

/** Wait for a submission already in flight, then staple its ticket to the artifact. */
export function collectSubmission(artifact, submissionId) {
  const credentials = notarizeCredentials();
  if (!credentials) throw new Error("needs APPLE_API_KEY, APPLE_API_KEY_ID and APPLE_API_ISSUER");

  process.stdout.write(`  • waiting on      ${submissionId}\n`);
  run("xcrun", ["notarytool", "wait", submissionId, ...credentials]);
  run("xcrun", ["stapler", "staple", artifact]);
  process.stdout.write(`  • stapled         ${path.basename(artifact)}\n`);
}

/**
 * The question that actually matters: will Gatekeeper run this on someone else's Mac?
 *
 * `codesign --verify` only answers "is the signature intact" — it says nothing about whether
 * that signature is one macOS trusts. This is the check that catches a bundle signed with
 * the wrong identity, or notarized but never stapled.
 */
export function assertGatekeeperAccepts(artifact) {
  process.stdout.write(`  • gatekeeper      ${path.basename(artifact)}\n`);

  // The app is assessed as something that executes — the real download-and-launch check:
  // signed with a trusted identity, notarized, stapled.
  if (artifact.endsWith(".app")) {
    run("spctl", ["--assess", "--type", "execute", "--verbose=4", artifact]);
  }

  // `stapler validate` is the check that matters for the .dmg. It is notarized and stapled but
  // NOT code-signed, and `spctl --assess` cannot assess an unsigned wrapper at all — it wants a
  // primary signature ("no usable signature" with the context, "Insufficient Context" without).
  // A validated staple means the notarization ticket is attached and matches the contents, so
  // Gatekeeper accepts it offline; the signed app inside was assessed above / at notarize time.
  run("xcrun", ["stapler", "validate", artifact]);
}

function run(command, args) {
  execFileSync(command, args, { stdio: "inherit" });
}
