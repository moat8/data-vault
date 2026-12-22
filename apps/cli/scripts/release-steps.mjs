/**
 * The CLI's release, as a library: the steps `release.mjs` runs, over a context that says which
 * build is being released and supplies the two things that touch the machine — running a command
 * (`gh`, `git`, `codesign`, `security`) and building the Flavor's binaries. `release.mjs` supplies
 * the real ones; `test/release.test.ts` fakes `gh`, `codesign`, `security` and the build, and runs
 * `git` only in repositories it created.
 *
 * The Flavor sets release repository, artifact names and the local policy checkout. Dev
 * releases are cut from `dev`. The `all` step builds, signs with the Developer ID in the
 * keychain, and publishes.
 *
 *     all          the whole Release: checks that need no build → build → doctor → feed → publish
 *     doctor       every precondition, read-only
 *     build        all four targets, signed with the Developer ID in the login keychain
 *     requirement  pin the Flavor's code requirement from that build — its first Release; never commits
 *     feed         write latest.json into the build output, beside the files it names
 *     publish      gh release create v<version> — the four .gz, latest.json and install.sh
 *     policy       <x.y.z> [message] — stage policy.json in the releases clone; never commits
 *
 * **Two files, two places**: the Update Feed is a Release asset,
 * uploaded in the same call as the files it names, so there is nothing to order and nothing to
 * commit; the Update Policy is committed to the releases repo's `main`, so the kill-switch is one
 * `git push` at a moment when there may be nothing to release. `policy` stages that file and prints
 * the commit — the maintainer controls publishing and the minimum supported version.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { isDeepStrictEqual } from "node:util";
import vm from "node:vm";
import zlib from "node:zlib";
import { createRequire } from "node:module";
import { AD_HOC, TARGETS, sha256File } from "./binary.mjs";
import { releaseCommand } from "./flavor.mjs";
import { INSTALLER_FILE, renderInstaller } from "./installer.mjs";

const { UPDATE_FEED_ASSET, UPDATE_FEED_SCHEMA_VERSION, releaseAssetUrl } = createRequire(
  import.meta.url,
)("../flavors.cjs");

/**
 * The Update Feed's `schemaVersion` — `flavors.cjs`'s `UPDATE_FEED_SCHEMA_VERSION`, which the
 * Installer reads too. Must equal `SUPPORTED_FEED_SCHEMA` in `src/update/feed.ts`
 * (`test/release.test.ts` parses what `feed` writes with the updater's own parser): the client
 * refuses any other value and keeps running, so changing it strands every Device in the field until
 * someone reinstalls it by hand.
 */
export const FEED_SCHEMA_VERSION = UPDATE_FEED_SCHEMA_VERSION;

/** The `Authority=` a Developer ID leaf certificate carries, before the team's name. */
const DEVELOPER_ID_AUTHORITY = "Developer ID Application:";

/** GitHub roles that can create a Release. */
const WRITE_PERMISSIONS = ["ADMIN", "MAINTAIN", "WRITE"];

export const STEPS = ["doctor", "build", "requirement", "feed", "publish", "all", "policy"];

/**
 * Run one step from `argv` (`<step> [args…] [--force]`). Throws on any failure, with the reason; a
 * step that throws has changed nothing it was not asked to (`doctor` changes nothing at all).
 */
export async function release(argv, context) {
  const [step, ...rest] = argv;
  const force = rest.includes("--force");
  const args = rest.filter((arg) => arg !== "--force");
  if (step === undefined) throw new Error(`which step?\n\n${usage(context)}`);

  if (STEPS.includes(step) && !["build", "requirement"].includes(step) && !context.flavor.releasesRepo) {
    throw new Error("Set MOAT8_CLI_RELEASES_REPO to your GitHub owner/repo.");
  }
  if (STEPS.includes(step) && step !== "policy") signingTeamId(context);

  switch (step) {
    case "doctor":
      noArgs(step, args);
      return doctor(context, { force });
    case "build":
      noArgs(step, args);
      if (force) throw new Error("build has no --force: it replaces the Flavor's build output every time");
      return build(context);
    case "requirement":
      noArgs(step, args);
      if (force) {
        throw new Error(
          "requirement has no --force: a pinned requirement is changed by a person, by hand, never by a flag",
        );
      }
      return requirement(context);
    case "feed":
      noArgs(step, args);
      return feed(context);
    case "publish":
      noArgs(step, args);
      return publish(context, { force });
    case "all":
      noArgs(step, args);
      return all(context, { force });
    case "policy":
      if (force) throw new Error("policy has no --force: it only ever stages a file");
      return policy(context, args);
    default:
      throw new Error(`unknown step '${step}'\n\n${usage(context)}`);
  }
}

function signingTeamId(context) {
  const team = context.env["MOAT8_SIGN_TEAM_ID"]?.trim();
  if (!/^[A-Z0-9]{10}$/.test(team ?? "")) {
    throw new Error("Set MOAT8_SIGN_TEAM_ID to your 10-character Apple Developer Team ID.");
  }
  return team;
}

export function usage({ flavor, clone }) {
  return (
    `Steps: ${STEPS.join(", ")}\n\n` +
    "  all          the whole Release: every check that needs no build, then build → doctor → feed → publish\n" +
    "               (--force re-uploads the assets of an existing tag). A Flavor's first Release stops\n" +
    "               after the build, for `requirement`\n" +
    "  doctor       every precondition; changes nothing\n" +
    "  build        all four targets, signed with the Developer ID in the login keychain\n" +
    "               (MOAT8_SIGN_IDENTITY picks one when there are several)\n" +
    "  requirement  write the code requirement of that build into the Flavor's row in flavors.cjs; never commits\n" +
    `  feed         write ${UPDATE_FEED_ASSET} into the build output, beside the files it names\n` +
    `  publish      create v<version> in ${flavor.releasesRepo} with the four .gz, ${UPDATE_FEED_ASSET} and ${INSTALLER_FILE}\n` +
    "               (--force re-uploads the assets of an existing tag)\n" +
    `  policy       <x.y.z> [message] — write and stage policy.json in ${clone}; never commits\n\n` +
    `Flavor: ${flavor.id} (MOAT8_FLAVOR). Releases clone: MOAT8_CLI_RELEASES_DIR overrides it.\n`
  );
}

// ---------------------------------------------------------------------------------------- steps

/**
 * Read-only: would `feed` and `publish` work right now? Every check runs and reports, so one run
 * shows everything that is wrong; then it throws if anything failed.
 */
async function doctor(context, { force = false } = {}) {
  const failures = await preflight(context, { force });
  if (failures.length > 0) {
    throw failedChecks(failures, "Nothing was changed.");
  }
  context.out(`\nReady. Next: ${command(context, "feed")}\n`);
}

/**
 * Write the Update Feed, `latest.json`, into the build output beside the files it names. Nothing
 * is staged and the releases clone is not touched: the Feed is a Release asset, and `publish`
 * uploads it with the files in one call, so no Release can exist without its Feed or the reverse.
 *
 * It needs the build's checks only, not GitHub: the digests it writes are re-measured on disk in
 * this run, never copied from the summary, because a Device decides what to execute from this file
 * alone.
 */
async function feed(context) {
  await writeFeed(context);
  context.out(
    `\n${UPDATE_FEED_ASSET} goes up with the files it names, in one call: ${command(context, "publish")}\n`,
  );
}

async function writeFeed(context) {
  const build = await checkBuild(context);
  if (build.failures.length > 0) {
    throw failedChecks(build.failures, `Nothing was written. Run ${command(context, "doctor")} for the whole picture.`);
  }

  const document = feedDocument(context, build.summary, build.digests);
  const file = feedPath(context);
  fs.writeFileSync(file, `${JSON.stringify(document, null, 2)}\n`);

  heading(context, "Update Feed");
  line(context, "written", file, true);
  line(context, "version", document.version, true);
  for (const target of TARGETS) {
    const entry = document.artifacts[target];
    line(context, target, `${entry.sha256.slice(0, 12)}…  ${mb(entry.size)}`, true);
  }
}

/**
 * Create the Release `v<version>` in the Flavor's repo with the four `.gz`, the Update Feed and the
 * Installer. The one step that writes to the network; it uploads only — never builds, never signs —
 * so what goes out is exactly what `doctor` just re-checked, and it runs every one of those checks
 * again first.
 *
 * `--force` re-uploads the assets of an existing tag (`gh release upload --clobber`) and rewrites its
 * notes to match them, to repair a botched upload — with `all`, a freshly built set. It is not a way
 * to replace a Release: a fix is a new version.
 */
async function publish(context, { force = false } = {}) {
  const failures = await preflight(context, { force });
  if (failures.length > 0) {
    throw failedChecks(failures, "Nothing was published.");
  }
  await upload(context);
}

/**
 * `publish` once its checks have passed — `all` runs them as its `doctor` stage, moments before.
 * `--force` has had its effect by then: those checks let a taken tag through, and a taken tag is
 * uploaded to rather than created.
 */
async function upload(context) {
  const { summary, digests } = await checkBuild(context);
  const { flavor, version } = context;
  const tag = releaseTag(version);

  // Refused rather than skipped: a Release without its Feed is invisible to every Device, and
  // `/releases/latest/download/latest.json` would 404 for all of them until the next Release.
  const file = feedPath(context);
  const expected = feedDocument(context, summary, digests);
  let written;
  try {
    written = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw new Error(`${file} is missing or unreadable. Run ${command(context, "feed")} first. Nothing was published.`);
  }
  if (!isDeepStrictEqual(written, expected)) {
    throw new Error(
      `${file} does not describe this build (it is left over from another one).\n` +
        `Run ${command(context, "feed")} again. Nothing was published.`,
    );
  }

  const assets = [
    ...TARGETS.map((target) => path.join(context.paths.bin, summary.artifacts[target].gzFile)),
    file,
    installerPath(context),
  ];
  // `preflight` has passed, so the tag is free, or — with --force — carries a Release to re-upload to.
  const exists = tagState(context, tag) === "released";

  context.out(`\nPublishing ${tag} to ${flavor.releasesRepo}\n`);
  for (const asset of assets) context.out(`  ${path.basename(asset)}\n`);
  context.out("\n");

  const args = exists
    ? ["release", "upload", tag, ...assets, "--repo", flavor.releasesRepo, "--clobber"]
    : [
        "release",
        "create",
        tag,
        ...assets,
        "--repo",
        flavor.releasesRepo,
        "--title",
        `${flavor.command} ${version}`,
        "--notes",
        releaseNotes(context, summary, digests),
        // What `/releases/latest/download/…` resolves to — the Feed every Device reads and the
        // Installer `/cli/install` serves. Never `--prerelease`: a prerelease is never "latest",
        // and each releases repo holds one Flavor's Releases, dev's included.
        "--latest",
      ];
  runGh(context, args);
  if (exists) {
    // The notes carry every file's sha256 — the one copy of what Devices trust that people read —
    // and the files just re-uploaded are not the ones they described: `all --force` rebuilt them,
    // and a new signature alone changes every darwin digest.
    runGh(context, ["release", "edit", tag, "--repo", flavor.releasesRepo, "--notes", releaseNotes(context, summary, digests)]);
  }

  context.out(`\nPublished ${tag}: ${releasePage(context)}\n`);
  context.out(
    `Devices read it from ${flavor.updateFeedUrl}\n` +
      "within one check (every 6 h, jittered). No server is in the update loop.\n",
  );
}

/**
 * The whole Release in one command — the desktop's `release:all` in the CLI's image. First every
 * check that needs no build, failing fast: the Flavor and its branch, the signing identity, a pinned
 * code requirement's shape, `gh`, access and a free tag, the releases clone and its floor. Then all
 * four targets, built and signed with the Developer ID the keychain holds (`build`); then `doctor` in
 * full over what was built; then the Update Feed; then `publish`. `--force` is passed through to
 * `publish` — re-upload the assets of an existing tag — as the desktop's is.
 *
 * Each stage runs the checks of the step it stands for, so `all` fails where that step would, and
 * every step stays runnable on its own.
 *
 * A Flavor's first Release stops after the build, before anything is published: its
 * `codeRequirement` is not pinned yet, and it can only be read off a Developer-ID-signed build of the
 * Flavor — the one just made. `requirement` writes it into the row; after the commit, `all` again
 * rebuilds with it baked in, which `doctor` requires.
 */
async function all(context, { force = false } = {}) {
  stage(context, "1/5", "checks that need no build");
  const before = await checksBeforeBuild(context, { force });
  if (before.failures.length > 0) throw failedChecks(before.failures, "Nothing was built.");

  stage(context, "2/5", "build");
  await buildSigned(context, before.identity);
  if (!isPinned(context.flavor.codeRequirement)) throw firstReleaseStop(context);

  stage(context, "3/5", "doctor");
  const failures = await preflight(context, { force });
  if (failures.length > 0) {
    throw failedChecks(failures, `The build is in ${context.paths.bin}. Nothing was published.`);
  }

  stage(context, "4/5", "Update Feed");
  await writeFeed(context);

  stage(context, "5/5", "publish");
  await upload(context);
}

/**
 * Every check `all` can make before it builds, cheapest first: the ones that would otherwise fail
 * only after a build of several minutes. Returns the failed checks' names and the identity to sign
 * with.
 */
async function checksBeforeBuild(context, { force }) {
  const failures = [...checkFlavor(context)];
  heading(context, "Signing");
  const signing = checkSigningIdentity(context);
  failures.push(...signing.failures);
  failures.push(...checkPinnedRequirement(context));
  failures.push(...(await checkGitHub(context, { force })));
  failures.push(...checkReleasesClone(context));
  return { failures, identity: signing.identity };
}

/** Where `all` stops on a Flavor's first Release, and the three commands that finish it. */
function firstReleaseStop(context) {
  const { flavor } = context;
  return new Error(
    `${flavor.id}'s first Release stops here, before anything is published: its code requirement is not\n` +
      `pinned yet, and it can only be read off a Developer-ID-signed build of ${flavor.id} — the one just made,\n` +
      `in ${context.paths.bin}. Three commands finish it${flavor.prerelease === null ? "" : `, on \`${DEV_RELEASE_BRANCH}\``}:\n\n` +
      `  ${command(context, "requirement")}\n` +
      `      reads the requirement off this build and writes it into apps/cli/flavors.cjs\n` +
      `  ${requirementCommit(context)}\n` +
      `  ${command(context, "all")}\n` +
      "      rebuilds with the requirement baked in, and publishes\n\n" +
      "Nothing was published.",
  );
}

/**
 * All four targets of the Flavor, signed with the Developer ID the login keychain holds —
 * `MOAT8_SIGN_IDENTITY` picks one when there are several. The release path's own build: the plain
 * `build:binary` scripts never look in the keychain (`buildBinaries`). It judges nothing it built;
 * `doctor` does.
 */
async function build(context) {
  heading(context, "Signing");
  const signing = checkSigningIdentity(context);
  if (signing.failures.length > 0) throw failedChecks(signing.failures, "Nothing was built.");
  await buildSigned(context, signing.identity);
  context.out(
    isPinned(context.flavor.codeRequirement)
      ? `\nNext: ${command(context, "doctor")}\n`
      : `\n${context.flavor.id}'s code requirement is not pinned yet — its first Release. Next: ${command(context, "requirement")}\n`,
  );
}

async function buildSigned(context, identity) {
  heading(context, "Build");
  line(context, "signing as", identity, true);
  try {
    await context.build({ identity });
  } finally {
    // What was measured before this build is not what is on disk now, whichever way it ended.
    buildChecks.delete(context);
  }
  line(context, "built", context.paths.bin, true);
}

/**
 * Pin the Flavor's code requirement, once per Flavor, before its first Release.
 * Reads the designated requirement off this build's darwin binaries with `codesign -d -r-` (reading a
 * signature runs nothing, and Apple TN3127 says to dump it, never write it by hand) and writes it
 * into the Flavor's row in `apps/cli/flavors.cjs`: that one line changes. It never commits; it prints
 * the commit, after which `all` rebuilds with the requirement baked in — this build baked `null`, and
 * `doctor` refuses it for that.
 *
 * Only from a build whose signatures `doctor` would pass (Developer ID, our team, the Flavor's
 * identifier), whose two darwin targets carry one requirement, and that requirement must pass the
 * shape check `doctor` holds the row to. A row already pinned is left alone: holding this text there
 * is nothing to do, and holding another, a change to what every darwin Device checks its updates
 * against is a person's decision, made by hand.
 */
async function requirement(context) {
  const { flavor } = context;
  const measured = await checkBuild(context);
  const failures = [...measured.failures, ...(await checkSignatures(context, measured.summary))];
  if (failures.length > 0) {
    throw failedChecks(failures, `Nothing was written. It needs a Developer-ID-signed build: ${command(context, "build")}`);
  }

  heading(context, "Code requirement");
  const { failures: unread, found } = await readRequirements(context, measured.summary);
  if (unread.length > 0) throw failedChecks(unread, "Nothing was written.");
  const texts = [...new Set(found.values())];
  if (texts.length !== 1) {
    throw new Error(
      `the darwin targets carry different requirements:\n${[...found].map(([target, text]) => `  ${target}: ${text}\n`).join("")}` +
        `One build signs both with one identity and one identifier, so this build is not what it says. Rebuild: ${command(context, "build")}. Nothing was written.`,
    );
  }
  const [text] = texts;
  const problem = requirementProblem(text, flavor, signingTeamId(context));
  if (problem) {
    throw new Error(`the requirement this build carries ${problem}:\n  ${text}\nNothing was written.`);
  }
  line(context, "designated", text, true);

  const file = context.flavorsFile;
  heading(context, file);
  const source = fs.readFileSync(file, "utf8");
  const current = loadFlavors(source)[flavor.id]?.codeRequirement ?? null;
  const edits = uncommittedEdits(context, file);
  if (current === text) {
    // Written by an earlier run: say the commit again if it has not been made.
    if (edits === null) {
      line(context, flavor.id, "already pinned to exactly this, and committed — nothing to write", true);
      context.out(`\nNext: ${command(context, "all")}\n`);
    } else {
      line(context, flavor.id, "already pinned to exactly this — nothing to write, but it is not committed", true);
      context.out(nextAfterPin(context, "Written earlier, not committed yet."));
    }
    return;
  }
  if (isPinned(current)) {
    throw new Error(
      `${flavor.id}'s codeRequirement in ${file} is already pinned, to another text:\n  ${current}\n` +
        `This build's is:\n  ${text}\n` +
        `Every darwin Device of ${flavor.id} checks its updates against the one it was built with, so changing it is a\n` +
        "decision, not a step: if you mean it, set the row back to null by hand, commit that, and run this again.\n" +
        "Nothing was written.",
    );
  }
  // The commit this step prints is path-limited, so it would carry any other edit to the file along.
  if (edits !== null) {
    throw new Error(
      `${file} ${edits}. Commit or discard them first, so the commit this step\nprints carries the requirement alone. Nothing was written.`,
    );
  }

  fs.writeFileSync(file, pinRequirement(source, flavor.id, text));
  line(context, flavor.id, `codeRequirement written to ${file}`, true);
  context.out(nextAfterPin(context, "Written, not committed, and not in this build: its binaries baked null."));
}

/** The commit a pinned requirement still needs, and the `all` after it. */
function nextAfterPin(context, said) {
  return (
    `\n${"─".repeat(78)}\n` +
    `${said} The commit is yours, then one more\n` +
    "`all`, which rebuilds with the requirement baked in and publishes:\n\n" +
    `  ${requirementCommit(context)}\n` +
    `  ${command(context, "all")}\n` +
    `${"─".repeat(78)}\n`
  );
}

/**
 * `null` when `file` is as its checkout's `HEAD` has it; otherwise what is wrong, as the end of a
 * sentence about the file — edits that are not committed, or that `git` could not tell.
 */
function uncommittedEdits(context, file) {
  const diff = context.run("git", ["diff", "--quiet", "HEAD", "--", file], { cwd: path.dirname(file) });
  if (diff.status === 0) return null;
  return diff.status === 1
    ? "has edits that are not committed"
    : `may have edits that are not committed — git could not tell: ${diff.stderr.trim() || "git diff failed"}`;
}

/** Each darwin target's designated requirement, as `codesign -d -r-` prints it for the published bytes. */
async function readRequirements(context, summary) {
  const { failures, fail } = report(context);
  const found = new Map();
  await eachDarwinBinary(context, summary, fail, async (target, file) => {
    const shown = context.run("codesign", ["-d", "-r-", file]);
    const text = shown.status === 0 ? designatedRequirement(`${shown.stdout}\n${shown.stderr}`) : null;
    if (text === null) {
      fail(target, `codesign -d -r- shows no designated requirement: ${(shown.stderr || shown.stdout).trim() || "no output"}`);
      return;
    }
    found.set(target, text);
  });
  return { failures, found };
}

/**
 * The text after `designated =>` in what `codesign -d -r-` prints, or `null`. An implicit requirement
 * is printed as `# designated => …`; the text is the same kind of thing either way.
 */
function designatedRequirement(report) {
  return /^(?:#\s*)?designated\s*=>\s*(.+?)\s*$/m.exec(report)?.[1] ?? null;
}

/**
 * `flavors.cjs`'s source with `id`'s `codeRequirement` set to `requirement`: that one line rewritten
 * in place, its indentation kept, every other byte as it was. Proven by loading both versions — the
 * one cell changed and nothing else did — or it throws, and nothing should be written.
 */
export function pinRequirement(source, id, requirement) {
  const lines = source.split("\n");
  const start = lines.findIndex((text) => text.trim() === `id: ${JSON.stringify(id)},`);
  const next = lines.findIndex((text, index) => index > start && /^\s*id: "/.test(text));
  const end = next === -1 ? lines.length : next;
  const at = start === -1 ? -1 : lines.findIndex((text, index) => index > start && index < end && /^\s*codeRequirement:/.test(text));
  if (at === -1) throw new Error(`found no codeRequirement line in ${id}'s row of flavors.cjs; paste it by hand`);
  lines[at] = `${/^\s*/.exec(lines[at])[0]}codeRequirement: ${JSON.stringify(requirement)},`;
  const pinned = lines.join("\n");

  const expected = structuredClone(loadFlavors(source));
  expected[id].codeRequirement = requirement;
  if (!isDeepStrictEqual(loadFlavors(pinned), expected)) {
    throw new Error(`rewriting ${id}'s codeRequirement line would change more than that cell of flavors.cjs; paste it by hand`);
  }
  return pinned;
}

/** The rows of a `flavors.cjs` source, loaded the way `require` would, without the module cache. */
function loadFlavors(source) {
  const module = { exports: {} };
  vm.compileFunction(source, ["module", "exports", "require"])(module, module.exports, (name) => {
    throw new Error(`flavors.cjs requires nothing, not ${name}`);
  });
  return module.exports.flavors;
}

/** The commit that records a pinned requirement: that file alone, from anywhere in the checkout. */
function requirementCommit(context) {
  const file = context.flavorsFile;
  const top = context.run("git", ["rev-parse", "--show-toplevel"], { cwd: path.dirname(file) });
  const subject = JSON.stringify(`chore(cli): pin the code requirement for ${context.flavor.id}`);
  if (top.status !== 0) return `git commit -m ${subject} -- ${file}`;
  const root = top.stdout.trim();
  return `git -C ${root} commit -m ${subject} -- ${path.relative(root, fs.realpathSync(file))}`;
}

/**
 * Write and stage `policy.json` — the Update Policy, the kill-switch — in the Flavor's releases
 * clone. **It never commits**; it prints the commit and the push. It is not part of a Release and
 * needs no build, no `gh` and no version bump: the floor is wanted at the moment a shipped build
 * turns out to be harmful, which is exactly when there may be nothing to release.
 *
 * The floor must be a plain `x.y.z`. The client reads a floor it cannot parse as no floor at all —
 * failing open is right in the field, and it means a typo here is a kill-switch that silently does
 * nothing, so this is the only place it can be caught. "Below the floor" compares `X.Y.Z` only,
 * so a prerelease floor would be meaningless anyway.
 */
async function policy(context, args) {
  const [floor, message, ...extra] = args;
  if (floor === undefined) {
    throw new Error(
      `policy needs the floor: ${command(context, "policy")} <x.y.z> [message]\n\n` +
        "It is the lowest version a Device may keep running. Below it, a Device with updates on takes\n" +
        "the newest Release at once; one with updates off or pinned stops syncing, keeps pulsing, and\n" +
        "says why — in your message, when you give one.",
    );
  }
  if (!PLAIN_VERSION.test(floor)) {
    throw new Error(
      `'${floor}' is not a plain major.minor.patch (like 0.3.0).\n` +
        "The client reads a floor it cannot parse as no floor, so a typo here would be a kill-switch\n" +
        "that silently does nothing. Nothing was changed.",
    );
  }
  if (extra.length > 0) {
    throw new Error(`policy takes one message; quote it: ${command(context, "policy")} ${floor} "…". Nothing was changed.`);
  }
  if (message !== undefined && message.trim() === "") {
    throw new Error("the message is empty; leave it out to let the client use its own words. Nothing was changed.");
  }

  const { clone } = context;
  const location = policyLocation(context.flavor);
  heading(context, "Releases clone");
  const failures = checkClone(context);
  if (failures.length > 0) {
    throw failedChecks(failures, "Nothing was changed.");
  }
  // An edit someone made by hand and never staged would be overwritten and staged without a word.
  // What an earlier `policy` run staged is fine to replace: that is how a message gets corrected.
  const unstaged = context.run("git", ["-C", clone, "diff", "--quiet", "--", location.file]);
  if (unstaged.status !== 0) {
    throw new Error(
      `${location.file} in ${clone} has edits that are not staged. Commit or discard them first\n` +
        `(\`git -C ${clone} diff -- ${location.file}\` shows them). Nothing was changed.`,
    );
  }

  // The desktop's shape: `minSupportedVersion`, and `message` only when there is one — the client
  // treats an absent message as none, and an absent key is cleaner than an explicit null.
  const document = message === undefined ? { minSupportedVersion: floor } : { minSupportedVersion: floor, message };
  fs.writeFileSync(path.join(clone, location.file), `${JSON.stringify(document, null, 2)}\n`);
  const added = context.run("git", ["-C", clone, "add", "--", location.file]);
  if (added.status !== 0) throw new Error(`git add ${location.file} in ${clone} failed: ${added.stderr.trim()}`);
  const staged = context.run("git", ["-C", clone, "status", "--short", "--", location.file]).stdout.trim();

  heading(context, "Update Policy");
  line(context, "minSupportedVersion", floor, true);
  line(context, "message", message === undefined ? "none — the client uses its own words" : JSON.stringify(message), true);
  line(context, "staged", staged || `no change — ${location.branch} already says this`, true);
  if (context.flavor.prerelease !== null) {
    context.out(
      `\n  ${context.flavor.id} versions are X.Y.Z-${context.flavor.prerelease}.N, and the floor compares X.Y.Z only: ${floor}\n` +
        `  stops nothing numbered ${floor}-${context.flavor.prerelease}.N. To stop a bad ${context.flavor.id} build, bump the patch,\n` +
        "  release that, and set the floor to it.\n",
    );
  }

  if (staged === "") {
    context.out(`\nNothing to commit: ${location.file} in ${clone} already says this.\n`);
    return;
  }
  const subject = `policy: minSupportedVersion ${floor}`;
  context.out(
    `\n${"─".repeat(78)}\nStaged, not committed. The commit and the push are yours:\n\n` +
      `  git -C ${clone} commit -m ${JSON.stringify(subject)} -- ${location.file}\n` +
      `  git -C ${clone} push origin ${location.branch}\n\n` +
      `Devices read ${context.flavor.updatePolicyUrl}\n` +
      "on their next check (every 6 h, jittered); no Release is involved.\n" +
      `${"─".repeat(78)}\n`,
  );
}

// ------------------------------------------------------------------------------------ preflight

/** A plain `x.y.z` with no leading zeros — the only floor the client is sure to parse. */
const PLAIN_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/**
 * Every check `doctor` makes, cheapest first, reported as it goes (re-hashing ~150 MB takes long
 * enough that silence would read as a hang). Returns the names of the failed ones.
 */
async function preflight(context, { force }) {
  const failures = [...checkFlavor(context)];
  const build = await checkBuild(context);
  failures.push(...build.failures);
  failures.push(...checkInstaller(context));
  failures.push(...(await checkSignatures(context, build.summary)));
  failures.push(...checkCodeRequirement(context, build.summary));
  failures.push(...(await checkGitHub(context, { force })));
  failures.push(...checkReleasesClone(context));
  return failures;
}

/** Which Flavor, repo and version this is — the first thing every report says — and its branch. */
function checkFlavor(context) {
  const { flavor, version } = context;
  heading(context, "Flavor");
  line(context, "flavor", `${flavor.id} — ${flavor.command} → ${flavor.baseUrl}`, true);
  line(context, "releases repo", flavor.releasesRepo, true);
  line(context, "version", `${version} (tag ${releaseTag(version)})`, true);
  return checkBranch(context);
}

/** The branch every dev Release is cut from. */
const DEV_RELEASE_BRANCH = "dev";

/**
 * dev Releases are cut from `dev` only: the version's `N` is a commit
 * count, so a build from another branch can carry a lower `N` than what is installed — refused as
 * an existing tag, or never offered as older. prod names its branch without judging it.
 */
function checkBranch(context) {
  const result = context.run("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: context.source });
  const branch = result.status === 0 ? result.stdout.trim() : null;
  if (context.flavor.prerelease === null) {
    line(context, "branch", branch ?? `unknown — ${result.stderr.trim()}`, true);
    return [];
  }
  if (branch === DEV_RELEASE_BRANCH) {
    line(context, "branch", branch, true);
    return [];
  }
  line(
    context,
    "branch",
    `${branch ?? "unknown"} — ${context.flavor.id} Releases are cut from \`${DEV_RELEASE_BRANCH}\` only: its version counts commits,\n` +
      `${INDENT}so a build from another branch can number itself below what Devices already run`,
    false,
  );
  return ["branch"];
}

/**
 * Which Developer ID the release signs with, reported under the current heading; `identity` is
 * `null` when there is none to use. Ported from the desktop's release script — its `resolveIdentity`
 * and `requireIdentity` (`apps/desktop/scripts/release.mjs`) over `developerIdIdentities`
 * (`sign.mjs`) — rather than imported: no app in this repo imports another's code, the desktop's
 * two live in a script that runs its pipeline when loaded, and they reach `security` with no seam a
 * test could hold. The desktop's reasoning, as it stands there:
 *
 * > Which certificate to sign with. Left to the keychain when there is exactly one, because naming it
 * > in `.env` is only useful when there is a choice to make — and a wrong guess between two
 * > identities is worse than being asked.
 *
 * `MOAT8_SIGN_IDENTITY` is that choice, matched as a substring. Two refusals go beyond the desktop's,
 * both before a build of several minutes: a `MOAT8_SIGN_IDENTITY` that matches more than one identity
 * (the desktop takes the first), and an identity that is not our team's, whose signature `doctor`
 * would refuse. Only the release path asks: the plain `build:binary` never looks in the keychain.
 */
function checkSigningIdentity(context) {
  const { failures, fail } = report(context);
  const name = "signing identity";
  if (context.platform !== "darwin") {
    fail(name, `signing needs macOS — codesign and the login keychain — and this is ${context.platform}`);
    return { failures, identity: null };
  }

  const found = context.run("security", ["find-identity", "-v", "-p", "codesigning"]);
  if (found.status !== 0) {
    fail(name, `security find-identity failed: ${found.stderr.trim() || "no answer"}`);
    return { failures, identity: null };
  }
  // `  1) <SHA-1> "<name>"`, one line per valid identity.
  const identities = [...found.stdout.matchAll(/^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"([^"]+)"/gm)]
    .map((match) => ({ hash: match[1].toUpperCase(), name: match[2] }))
    .filter((identity) => identity.name.startsWith(DEVELOPER_ID_AUTHORITY));
  const listed = (entries) => entries.map(({ hash, name: named }) => `\n${INDENT}  ${hash}  ${named}`).join("");
  const configured = (context.env["MOAT8_SIGN_IDENTITY"] ?? "").trim();

  if (identities.length === 0) {
    fail(
      name,
      "no Developer ID Application certificate in the login keychain. Create one at\n" +
        `${INDENT}https://developer.apple.com/account/resources/certificates (choose the G2 Sub-CA profile\n` +
        `${INDENT}type) and install it — guides/client-releases.md — then run this again`,
    );
    return { failures, identity: null };
  }
  // A name, or any part of one — or the SHA-1, the one way to tell apart two certificates that share
  // a name, which a renewal leaves in the keychain until the old one expires.
  const matches =
    configured === ""
      ? identities
      : identities.filter((identity) => identity.name.includes(configured) || identity.hash === configured.toUpperCase());
  if (matches.length !== 1) {
    fail(
      name,
      configured === ""
        ? `${identities.length} Developer ID Application identities in the keychain; set MOAT8_SIGN_IDENTITY to pick\n` +
            `${INDENT}one — any part of its name, or its SHA-1:${listed(identities)}`
        : matches.length === 0
          ? `MOAT8_SIGN_IDENTITY="${configured}" does not match any of:${listed(identities)}`
          : `MOAT8_SIGN_IDENTITY="${configured}" matches ${matches.length} of them — give more of the name, or the SHA-1:${listed(matches)}`,
    );
    return { failures, identity: null };
  }
  const [chosen] = matches;
  const teamId = signingTeamId(context);
  if (!chosen.name.endsWith(`(${teamId})`)) {
    fail(name, `${chosen.name} does not belong to the configured team (${teamId})`);
    return { failures, identity: null };
  }
  // `codesign --sign <name>` refuses a name two identities share; their SHA-1 is unambiguous.
  const shared = identities.filter((identity) => identity.name === chosen.name).length > 1;
  const identity = shared ? chosen.hash : chosen.name;
  const why = configured === "" ? "the only one in the keychain" : "MOAT8_SIGN_IDENTITY";
  line(context, name, `${chosen.name}${shared ? ` (${chosen.hash})` : ""} — ${why}`, true);
  return { failures, identity };
}

/**
 * Before a build, the code requirement as the row holds it: a pinned one must look like the Flavor's
 * own (`requirementProblem`) and be committed — a pin `requirement` wrote and nobody committed would
 * be baked into a Release no commit describes, and dev's `-dev.N` would not count it. An unpinned one
 * is not a failure but a Flavor's first Release, which `all` builds and then stops for `requirement`.
 * Whether a build baked it is `checkCodeRequirement`'s question, after the build.
 */
function checkPinnedRequirement(context) {
  const { flavor } = context;
  heading(context, "Code requirement");
  if (!isPinned(flavor.codeRequirement)) {
    line(
      context,
      "code requirement",
      `not pinned — ${flavor.id}'s first Release: this run builds, then stops before publishing for\n` +
        `${INDENT}${command(context, "requirement")}`,
      null,
    );
    return [];
  }
  const problem = requirementProblem(flavor.codeRequirement, flavor, signingTeamId(context));
  if (problem) {
    line(context, "code requirement", misPinned(context, problem), false);
    return ["code requirement"];
  }
  const edits = uncommittedEdits(context, context.flavorsFile);
  if (edits !== null) {
    line(
      context,
      "code requirement",
      `pinned, but ${context.flavorsFile} ${edits}. A Release is built from what is\n` +
        `${INDENT}committed — commit it first: ${requirementCommit(context)}`,
      false,
    );
    return ["code requirement"];
  }
  line(context, "code requirement", `pinned — identifier "${flavor.codeSigningIdentifier}", team ${signingTeamId(context)}`, true);
  return [];
}

/** Whether a row's `codeRequirement` holds anything — `null`, empty and blank are not pinned. */
function isPinned(requirement) {
  return typeof requirement === "string" && requirement.trim() !== "";
}

/** What to say about a pinned requirement that fails `requirementProblem`. */
function misPinned(context, problem) {
  const { flavor } = context;
  return (
    `${flavor.id}'s codeRequirement in apps/cli/flavors.cjs ${problem}.\n` +
    `${INDENT}Never write it by hand: set the row back to null, commit, and let ${command(context, "all")}\n` +
    `${INDENT}build and stop for ${command(context, "requirement")}, which dumps it with codesign -d -r-`
  );
}

/** The releases clone, and — once it is one — the floor of its Update Policy. */
function checkReleasesClone(context) {
  heading(context, "Releases clone");
  const failures = checkClone(context);
  return failures.length === 0 ? checkFloor(context) : failures;
}

/** Each context's build checks, measured once. */
const buildChecks = new WeakMap();

/**
 * The build output: its summary present, for this Flavor and this version, all four targets, and
 * every `.gz` re-hashed against it. Memoized per context — `all` and `publish` ask twice, and it
 * re-hashes every file.
 */
function checkBuild(context) {
  if (!buildChecks.has(context)) buildChecks.set(context, measureBuild(context));
  return buildChecks.get(context);
}

async function measureBuild(context) {
  const { flavor, version, paths } = context;
  const { failures, fail } = report(context);
  const rebuild = rebuildHint(flavor);

  heading(context, "Build");
  let summary;
  try {
    summary = JSON.parse(fs.readFileSync(paths.summary, "utf8"));
  } catch (error) {
    fail(
      "build summary",
      error?.code === "ENOENT" ? `missing at ${paths.summary} — ${rebuild}` : `unreadable (${error.message}) — ${rebuild}`,
    );
    return { failures, summary: null, digests: {} };
  }
  line(context, "build summary", `${paths.summary}, built ${summary.builtAt} on Node ${summary.node}`, true);

  if (summary.flavor !== flavor.id) fail("summary flavor", `built for ${summary.flavor}, releasing ${flavor.id} — ${rebuild}`);
  if (summary.version === version) {
    line(context, "summary version", version, true);
  } else {
    fail("summary version", `the build is ${summary.version}, this checkout is ${version} — ${rebuild}`);
  }

  // `build-binary.mjs` rewrites the summary whole, so a target missing here does not exist at all,
  // and a Feed naming three would leave one platform's Devices on a URL that 404s for ever.
  const missing = TARGETS.filter((target) => !summary.artifacts?.[target]);
  if (missing.length === 0) {
    line(context, "targets", TARGETS.join(", "), true);
  } else {
    fail("targets", `missing ${missing.join(", ")} — a Release needs all four: ${rebuild}`);
  }

  // Re-hashed, never taken on trust: the digest is the whole integrity story once the bytes leave
  // this machine — the Installer and the updater check it before executing anything.
  const digests = {};
  for (const target of TARGETS) {
    const artifact = summary.artifacts?.[target];
    if (!artifact) continue;
    const file = path.join(paths.bin, artifact.gzFile);
    if (!fs.existsSync(file)) {
      fail(target, `${artifact.gzFile} is missing from ${paths.bin}`);
      continue;
    }
    const actual = await sha256File(file);
    const size = fs.statSync(file).size;
    if (actual !== artifact.sha256) {
      fail(target, `${artifact.gzFile} hashes to ${actual}\n${INDENT}the summary says ${artifact.sha256}`);
      continue;
    }
    if (size !== artifact.size) {
      fail(target, `${artifact.gzFile} is ${size} bytes, the summary says ${artifact.size}`);
      continue;
    }
    digests[target] = actual;
    line(context, target, `${artifact.gzFile}  ${mb(size)}  ${actual.slice(0, 12)}…  verified`, true);
  }
  return { failures, summary, digests };
}

/**
 * The Installer is in the build output, and is exactly what this checkout generates for the Flavor —
 * not one left from an older build of the template, edited by hand, or the other Flavor's. The build
 * writes it (`buildBinaries`), so a mismatch means rebuilding.
 */
function checkInstaller(context) {
  const { flavor } = context;
  const rebuild = rebuildHint(flavor);
  heading(context, "Installer");
  const file = installerPath(context);
  if (!fs.existsSync(file)) {
    line(
      context,
      INSTALLER_FILE,
      `missing at ${file} — ${rebuild}\n` +
        `${INDENT}A Release without it would 404 \`curl -fsSL ${flavor.installerUrl} | sh\` until the next one`,
      false,
    );
    return ["installer"];
  }
  if (fs.readFileSync(file, "utf8") !== renderInstaller(flavor)) {
    line(context, INSTALLER_FILE, `${INSTALLER_FILE} is not what this checkout generates for ${flavor.id} — ${rebuild}`, false);
    return ["installer"];
  }
  line(context, INSTALLER_FILE, `${file}, as this checkout generates it for ${flavor.id}`, true);
  return [];
}

/**
 * The darwin binaries carry a Developer ID signature with the Flavor's identifier and our team.
 * An ad-hoc one fails: its designated requirement pins the exact build, so TCC would see every
 * self-update as a new program and the background service would silently lose the file access it
 * was granted (see Apple TN3127).
 *
 * What is checked is what is published: each `.gz`, decompressed into a temporary directory, never
 * the executable left beside it, which a later edit could have made differ. Reading a signature
 * executes nothing.
 */
async function checkSignatures(context, summary) {
  heading(context, "Signatures");
  const { failures, fail } = report(context);
  if (context.platform !== "darwin") {
    fail("codesign", `signatures can be checked only on macOS, and this is ${context.platform}`);
    return failures;
  }
  if (!summary) {
    line(context, "signing", "not checked — there is no build", null);
    return failures;
  }

  const { flavor } = context;
  const signing = summary.signing;
  if (!signing || signing.identity === AD_HOC) {
    fail(
      "signing",
      "the build signed ad-hoc — a plain build:binary, with MOAT8_SIGN_IDENTITY unset. Not for a Release:\n" +
        `${INDENT}${rebuildHint(flavor)}, which signs with the Developer ID in the login keychain`,
    );
  } else {
    line(context, "signing", signing.identity, true);
  }

  await eachDarwinBinary(context, summary, fail, async (target, file) => {
    const verified = context.run("codesign", ["--verify", "--strict", file]);
    if (verified.status !== 0) {
      fail(target, `codesign rejects it: ${(verified.stderr || verified.stdout).trim() || "not signed"}`);
      return;
    }
    const display = context.run("codesign", ["--display", "--verbose=2", file]);
    const problem = signatureProblem(parseSignature(`${display.stdout}\n${display.stderr}`), flavor, signingTeamId(context));
    if (problem) {
      fail(target, problem);
    } else {
      line(context, target, `Developer ID, ${flavor.codeSigningIdentifier}, team ${signingTeamId(context)}`, true);
    }
  });
  return failures;
}

/**
 * Each darwin target of the build as it will be published: its `.gz`, decompressed into a temporary
 * directory of its own and handed to `visit(target, file)` — never the executable left beside it,
 * which a later edit could have made differ. A `.gz` that is missing has already failed under Build.
 */
async function eachDarwinBinary(context, summary, fail, visit) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "moat8-cli-release-"));
  try {
    for (const target of TARGETS.filter((name) => name.startsWith("darwin-"))) {
      const artifact = summary.artifacts?.[target];
      const gz = artifact && path.join(context.paths.bin, artifact.gzFile);
      if (!gz || !fs.existsSync(gz)) continue;
      const file = path.join(scratch, artifact.file);
      try {
        await pipeline(fs.createReadStream(gz), zlib.createGunzip(), fs.createWriteStream(file));
      } catch (error) {
        fail(target, `${artifact.gzFile} does not decompress: ${error.message}`);
        continue;
      }
      await visit(target, file);
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** The fields of `codesign --display --verbose=2` that decide whether a Release may ship. */
export function parseSignature(report) {
  const field = (name) => new RegExp(`^${name}=(.*)$`, "m").exec(report)?.[1]?.trim() ?? null;
  const authorities = [...report.matchAll(/^Authority=(.*)$/gm)].map((match) => match[1].trim());
  const team = field("TeamIdentifier");
  return {
    identifier: field("Identifier"),
    teamIdentifier: team === "not set" ? null : team,
    authorities,
    adHoc: field("Signature") === "adhoc",
  };
}

/** Why `signature` is not a Release's, or `null` when it is. */
export function signatureProblem(signature, flavor, teamId) {
  if (signature.adHoc) return "signed ad-hoc — TCC would treat every self-update as a new program";
  if (!signature.authorities[0]?.startsWith(DEVELOPER_ID_AUTHORITY)) {
    return `not a Developer ID signature (leaf: ${signature.authorities[0] ?? "none"})`;
  }
  if (signature.teamIdentifier !== teamId) {
    return `signed by team ${signature.teamIdentifier ?? "not set"}, expected ${teamId}`;
  }
  if (signature.identifier !== flavor.codeSigningIdentifier) {
    return `identifier ${signature.identifier ?? "none"}, but ${flavor.id} is ${flavor.codeSigningIdentifier}`;
  }
  return null;
}

/**
 * The Flavor's `codeRequirement` is pinned, looks like its own, and is what this build baked in —
 * whenever the build has a darwin target. A darwin Device checks every update against the requirement
 * in the binary it is running, and refuses every one while that is `null`. So a Release
 * built without a pinned requirement would leave every darwin Device installed from it unable to
 * update, for good: only a reinstall would move it. The row is read, never a signature — no `codesign` here.
 *
 * The baked copy is compared because pinning happens between two builds (build, `requirement`,
 * commit, rebuild): a prod build from before the pin has the same version as one after it, and would
 * pass every other check while carrying `null`.
 */
function checkCodeRequirement(context, summary) {
  const { flavor, paths } = context;
  heading(context, "Code requirement");
  const { failures, fail } = report(context);
  // With no build there is nothing to say otherwise, and a Release needs all four targets.
  const darwin = TARGETS.filter((target) => target.startsWith("darwin-") && (!summary || summary.artifacts?.[target]));
  if (darwin.length === 0) {
    line(context, "code requirement", "not needed — this build has no darwin target", null);
    return failures;
  }

  const requirement = flavor.codeRequirement;
  if (!isPinned(requirement)) {
    const executable = summary ? path.join(paths.bin, summary.artifacts[darwin[0]].file) : "<its darwin executable>";
    fail(
      "code requirement",
      `${flavor.id}'s codeRequirement in apps/cli/flavors.cjs is not pinned. Every darwin Device installed from this Release\n` +
        `${INDENT}would refuse every update, for good — only a reinstall would move it. Pin it first, from a\n` +
        `${INDENT}Developer-ID-signed build of ${flavor.id}: ${command(context, "requirement")} runs\n` +
        `${INDENT}  codesign -d -r- ${executable}\n` +
        `${INDENT}(reading a signature runs nothing) and writes the text after "designated =>" into the row. Then\n` +
        `${INDENT}commit, and ${command(context, "all")} rebuilds and publishes —\n` +
        `${INDENT}guides/client-releases.md`,
    );
    return failures;
  }

  const problem = requirementProblem(requirement, flavor, signingTeamId(context));
  if (problem) {
    fail("code requirement", misPinned(context, problem));
    return failures;
  }

  // A summary written before the build recorded this carries none, and counts as `null`.
  const baked = summary?.codeRequirement ?? null;
  if (summary && baked !== requirement) {
    fail(
      "code requirement",
      (baked === null
        ? "the build baked none — it was made before the row was pinned, and its darwin binaries would\n" +
          `${INDENT}refuse every update`
        : "the build baked a different one than the row holds, and its darwin binaries would check\n" +
          `${INDENT}updates against that`) + ` — ${rebuildHint(flavor)}`,
    );
    return failures;
  }
  line(context, "code requirement", `pinned — identifier "${flavor.codeSigningIdentifier}", team ${signingTeamId(context)}`, true);
  return failures;
}

/**
 * Why `requirement` does not look like `flavor`'s designated requirement, or `null` when it does.
 *
 * Substrings, not a parse: the requirement language is compiled by Apple's `csreq`, which `doctor`
 * must not run, and a parse would only say the text is well-formed, not that it is ours. These catch
 * the likely mistakes — the other Flavor's requirement, a hand-written short one, `codesign`'s whole
 * line pasted with its `designated =>`. The identifier is matched with its quotes, as `codesign` prints it, so
 * prod's `space.moat8.cli` does not match inside dev's `space.moat8.cli.dev`.
 */
function requirementProblem(requirement, flavor, teamId) {
  // Anywhere, not only at the start: `codesign` prints an implicit requirement as `# designated => …`.
  if (/designated\s*=>/.test(requirement)) return 'carries "designated =>" — paste only the text after it';
  if (!requirement.includes(`identifier "${flavor.codeSigningIdentifier}"`)) {
    return `does not pin identifier "${flavor.codeSigningIdentifier}"`;
  }
  if (!requirement.includes("anchor apple generic")) return "does not require a certificate Apple issued (anchor apple generic)";
  if (!new RegExp(`certificate leaf\\[subject\\.OU\\]\\s*=\\s*"?${teamId}"?\\b`).test(requirement)) {
    return `does not pin Apple Developer Team ID ${teamId}`;
  }
  return null;
}

/**
 * `gh` is installed and authenticated — `gh auth login` or `GH_TOKEN`, which `gh` reads itself —
 * can write to the Flavor's repo, and the tag is free. Only `gh`'s read-only commands run here.
 */
async function checkGitHub(context, { force }) {
  const { flavor } = context;
  const tag = releaseTag(context.version);
  const { failures, fail } = report(context);

  heading(context, "GitHub");
  if (context.run("gh", ["--version"]).status !== 0) {
    fail("gh", "not installed — https://cli.github.com, then `gh auth login` (or set GH_TOKEN)");
    return failures;
  }
  line(context, "gh", "installed", true);

  // github.com only: `gh auth status` alone fails when a login to any other host has gone stale.
  const auth = context.run("gh", ["auth", "status", "--hostname", "github.com"]);
  if (auth.status !== 0) {
    fail("gh auth", "not authenticated — `gh auth login`, or set GH_TOKEN");
    return failures;
  }
  line(context, "gh auth", "authenticated", true);

  // A public repo is readable by anyone, so reaching it proves nothing; the viewer's role on it is
  // what says whether `gh release create` will be allowed. It is the *account's* role, though: a
  // fine-grained token without Contents: write still passes here and fails only at `publish`, and
  // no read-only call can tell the two apart.
  const view = context.run("gh", ["repo", "view", flavor.releasesRepo, "--json", "viewerPermission"]);
  let permission = null;
  try {
    permission = view.status === 0 ? JSON.parse(view.stdout).viewerPermission ?? null : null;
  } catch {
    permission = null;
  }
  if (permission === null) {
    fail("releases repo", `${flavor.releasesRepo} is not reachable: ${view.stderr.trim() || "no answer"}`);
    return failures;
  }
  if (!WRITE_PERMISSIONS.includes(permission)) {
    fail("releases repo", `${flavor.releasesRepo}: ${permission} — publishing needs write access`);
    return failures;
  }
  line(context, "releases repo", `${flavor.releasesRepo} (${permission})`, true);

  const state = tagState(context, tag);
  if (state === "free") {
    line(context, "tag", `${tag} is free`, true);
  } else if (state === "released" && force) {
    line(context, "tag", `${tag} exists — --force: its assets will be re-uploaded`, true);
  } else if (state === "released") {
    fail(
      "tag",
      `${tag} is already published. Releases are immutable, so a fix is a new version: bump\n` +
        `${INDENT}apps/cli/package.json${flavor.prerelease === null ? "" : " (or commit on dev)"}, rebuild, and release that`,
    );
  } else if (state === "tag only") {
    // --force cannot help: there is no Release to upload to, and creating one would adopt a tag
    // someone pushed by hand, pointing at whatever commit they chose.
    fail(
      "tag",
      `${tag} exists in ${flavor.releasesRepo} as a bare tag, with no Release. Not even --force\n` +
        `${INDENT}publishes over it: find out who pushed it, and delete it by hand or release a new version`,
    );
  } else {
    fail("tag", `could not tell whether ${tag} exists: ${state.unknown}`);
  }
  return failures;
}

/**
 * What `tag` is in the Flavor's repo: `"free"`, `"released"` (a Release carries it), `"tag only"`
 * (a git tag with no Release), or `{ unknown }` when `gh` could not say. The bare tag is asked about
 * because it makes `gh release create` fail — or succeed against a commit nobody chose.
 */
function tagState(context, tag) {
  const repo = context.flavor.releasesRepo;
  const view = context.run("gh", ["release", "view", tag, "--repo", repo, "--json", "tagName"]);
  if (view.status === 0) return "released";
  if (!/release not found/i.test(view.stderr)) return { unknown: view.stderr.trim() || "gh release view failed" };

  const ref = context.run("gh", ["api", `repos/${repo}/git/ref/tags/${tag}`]);
  if (ref.status === 0) return "tag only";
  if (!/HTTP 404/.test(ref.stderr)) return { unknown: ref.stderr.trim() || "gh api failed" };
  return "free";
}

/**
 * The releases clone — where `policy` stages the kill-switch — is present, is a repository of its
 * own, has the Flavor's repo as `origin`, and is on the branch the Update Policy is read from.
 * Checked by `doctor` too: finding the clone missing while pulling an emergency lever is the worst
 * time to find out. Only read-only `git` runs here.
 */
function checkClone(context) {
  const { clone, flavor } = context;
  const branch = policyLocation(flavor).branch;
  if (!fs.existsSync(path.join(clone, ".git"))) {
    line(
      context,
      "clone",
      `${clone} is not a clone — \`git clone git@github.com:${flavor.releasesRepo}.git ${clone}\`, or set MOAT8_CLI_RELEASES_DIR`,
      false,
    );
    return ["clone"];
  }
  line(context, "clone", clone, true);

  const origin = context.run("git", ["-C", clone, "remote", "get-url", "origin"]).stdout.trim();
  if (!originIsRepo(origin, flavor.releasesRepo)) {
    line(context, "origin", `${origin || "unset"}, expected ${flavor.releasesRepo}`, false);
    return ["origin"];
  }
  line(context, "origin", origin, true);

  const head = context.run("git", ["-C", clone, "rev-parse", "--abbrev-ref", "HEAD"]).stdout.trim();
  if (head !== branch) {
    line(context, "clone branch", `${head || "unknown"} — Devices read the Update Policy from \`${branch}\``, false);
    return ["clone branch"];
  }
  line(context, "clone branch", head, true);
  return [];
}

/**
 * The version being released is not below the clone's Update Policy floor — a Release under the
 * floor would be one every Device refuses to settle on. Compares `X.Y.Z` only, as the client does,
 * and reads the clone as it is on disk, which may be behind its origin.
 */
function checkFloor(context) {
  const file = path.join(context.clone, policyLocation(context.flavor).file);
  if (!fs.existsSync(file)) {
    line(context, "floor", "no policy.json — no floor", true);
    return [];
  }
  let floor;
  try {
    floor = JSON.parse(fs.readFileSync(file, "utf8")).minSupportedVersion;
  } catch (error) {
    line(context, "floor", `${file} is not JSON (${error.message}) — Devices read that as no floor`, false);
    return ["floor"];
  }
  const release = coreOf(context.version);
  const minimum = typeof floor === "string" ? coreOf(floor) : null;
  if (!release || !minimum) {
    line(context, "floor", `${String(floor)} — unparseable, which Devices read as no floor`, false);
    return ["floor"];
  }
  if (compareCore(release, minimum) < 0) {
    line(context, "floor", `${context.version} is below the floor ${floor} in ${file}`, false);
    return ["floor"];
  }
  line(context, "floor", `${floor} — ${context.version} is at or above it`, true);
  return [];
}

// -------------------------------------------------------------------------------------- helpers

/**
 * The releases clone of `flavor` on this machine: `MOAT8_CLI_RELEASES_DIR` when set, else a sibling
 * of the main checkout named after the Flavor’s repository. A linked worktree may live elsewhere.
 */
export function releasesClone(flavor, { env = process.env, run, cwd }) {
  const override = (env["MOAT8_CLI_RELEASES_DIR"] ?? "").trim();
  if (override !== "") return path.resolve(override);

  const name = flavor.releasesRepo.split("/")[1];
  if (!name) return "(set MOAT8_CLI_RELEASES_REPO)";
  const common = run("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd });
  const gitDir = common.status === 0 ? common.stdout.trim() : null;
  const checkout = gitDir === null ? path.resolve(cwd, "../..") : path.basename(gitDir) === ".git" ? path.dirname(gitDir) : gitDir;
  return path.join(path.dirname(checkout), name);
}

/** Where the Update Policy lives in the releases repo, read off the row's `updatePolicyUrl`. */
function policyLocation(flavor) {
  // https://raw.githubusercontent.com/<owner>/<repo>/<branch>/<file>
  const [, , , branch, ...file] = new URL(flavor.updatePolicyUrl).pathname.split("/");
  return { branch, file: file.join("/") };
}

function originIsRepo(url, repo) {
  const escaped = repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^(?:https://github\\.com/|git@github\\.com:|ssh://git@github\\.com/)${escaped}(?:\\.git)?/?$`, "i").test(url);
}

function feedDocument({ flavor, version }, summary, digests) {
  return {
    schemaVersion: FEED_SCHEMA_VERSION,
    version,
    artifacts: Object.fromEntries(
      TARGETS.map((target) => [
        target,
        {
          // Absolute: the Feed is read through a redirect from `/releases/latest/`, or from one
          // Release's own URL, so there is no one directory a relative URL could resolve against.
          url: releaseAssetUrl(flavor, summary.artifacts[target].gzFile, version),
          sha256: digests[target],
          size: summary.artifacts[target].size,
        },
      ]),
    ),
  };
}

/**
 * The Release's body: how to install, and every file with the digest the Feed carries, so the two
 * can be compared by eye — the Release page is the only human-readable copy of what a Device is told
 * to trust.
 */
function releaseNotes({ flavor, version }, summary, digests) {
  const rows = TARGETS.map((target) => {
    const artifact = summary.artifacts[target];
    return `| \`${target}\` | \`${artifact.gzFile}\` | ${mb(artifact.size)} | \`${digests[target]}\` |`;
  }).join("\n");
  return (
    `${flavor.command} ${version} — the Moat8 CLI for ${flavor.baseUrl}\n\n` +
    "## Install\n\n" +
    "```sh\n" +
    `curl -fsSL ${flavor.installerUrl} | sh\n` +
    "```\n\n" +
    `This version exactly: \`curl -fsSL ${flavor.installerUrl} | MOAT8_VERSION=${version} sh\`\n\n` +
    "## Files\n\n" +
    "Each is one gzipped executable. The sha256 is over the `.gz` **as downloaded** — what the\n" +
    `Installer and the background service verify before running anything, and what \`${UPDATE_FEED_ASSET}\` carries.\n\n` +
    "| target | file | size | sha256 |\n| --- | --- | --- | --- |\n" +
    `${rows}\n\n` +
    "## Update Feed\n\n" +
    `Devices read \`${UPDATE_FEED_ASSET}\` from ${flavor.updateFeedUrl}, which always redirects to the newest\n` +
    `Release's copy; a pinned install reads this Release's own at ${releaseAssetUrl(flavor, UPDATE_FEED_ASSET, version)}.\n` +
    `The Update Policy (the kill-switch) is ${flavor.updatePolicyUrl}.\n`
  );
}

function feedPath(context) {
  return path.join(context.paths.bin, UPDATE_FEED_ASSET);
}

function installerPath(context) {
  return path.join(context.paths.bin, INSTALLER_FILE);
}

/** A Release's page, for people. `releaseAssetUrl` addresses files; this is the one page. */
function releasePage({ flavor, version }) {
  return `https://github.com/${flavor.releasesRepo}/releases/tag/${releaseTag(version)}`;
}

/** How to rebuild this Flavor for a Release: the release's own build, signed with the keychain's Developer ID. */
function rebuildHint(flavor) {
  return `rebuild: ${command({ flavor }, "build")}`;
}

/** Run a `gh` that writes, its output shown as it runs; throw if it fails. */
function runGh(context, args) {
  const result = context.run("gh", args, { inherit: true });
  if (result.status !== 0) {
    // Its own output went to the terminal, above this line; `stderr` holds only a failure to start.
    const why = result.stderr.trim();
    throw new Error(`gh release ${args[1]} exited with ${result.status ?? "a signal"}${why ? `: ${why}` : " — its output is above"}`);
  }
}

/** How to run a step for this Flavor, as the maintainer would. */
function command({ flavor }, step) {
  return releaseCommand(flavor, step);
}

function coreOf(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version);
  return match ? match.slice(1, 4).map(Number) : null;
}

function compareCore(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

function noArgs(step, args) {
  if (args.length > 0) throw new Error(`${step} takes no arguments (got ${args.join(" ")})`);
}

function mb(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Where a report's second line starts: under the value, past `line`'s marker and padded name. */
const INDENT = " ".repeat(25);

/** A section's checks: `fail` prints a ✗ and remembers the check's name in `failures`. */
function report(context) {
  const failures = [];
  const fail = (name, detail) => {
    line(context, name, detail, false);
    failures.push(name);
  };
  return { failures, fail };
}

function failedChecks(failures, outcome) {
  return new Error(`${failures.length} check(s) failed: ${failures.join(", ")}\n${outcome}`);
}

/** A Release's tag. Each releases repo holds only this client's Releases, so there is no prefix. */
function releaseTag(version) {
  return `v${version}`;
}

/** One stage of `all` — `1/5 checks that need no build` — so a long run reads as the steps it is. */
function stage(context, count, name) {
  context.out(`\n── ${count} ${name} ${"─".repeat(Math.max(3, 72 - name.length))}\n`);
}

function heading(context, text) {
  context.out(`\n${text}\n`);
}

/** One check's outcome: `ok` true is ✓, false is ✗ (a failure), `null` is · (not checked). */
function line(context, name, value, ok) {
  context.out(`  ${ok === null ? "·" : ok ? "✓" : "✗"} ${name.padEnd(20)} ${value}\n`);
}
