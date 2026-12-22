import { FatalBackendError, LocalVaultClaimError } from "@moat8/client-core";
import { flagBoolean, parseArgs } from "./args.js";
import { enrollCommand } from "./commands/enroll.js";
import { installCommand } from "./commands/install.js";
import { listCommand } from "./commands/list.js";
import { removeCommand } from "./commands/remove.js";
import { statusCommand } from "./commands/status.js";
import { syncCommand } from "./commands/sync.js";
import { uninstallCommand } from "./commands/uninstall.js";
import { watchCommand } from "./commands/watch.js";
import { BUILD_INFO } from "./build-info.js";
import { createContext } from "./context.js";
import type { BuildInfo } from "./flavor.js";
import { usage } from "./help.js";
import { createReporter, updateAdvice } from "./output.js";
import type { RunOptions } from "./run-options.js";

const COMMANDS = {
  enroll: enrollCommand,
  sync: syncCommand,
  watch: watchCommand,
  status: statusCommand,
  list: listCommand,
  remove: removeCommand,
  install: installCommand,
  uninstall: uninstallCommand,
} as const;

/**
 * Run one invocation of the CLI.
 *
 * `build` is which program this is — the Flavor's row and the version — and it is an input like
 * `argv`: the bundle bakes it in (`BUILD_INFO`), and a test hands in the dev build without building
 * one. Nothing downstream reads an identity value from anywhere else. `options` is the same idea for
 * the machine: the parts a test replaces (the service manager), each defaulting to the real one.
 */
export async function run(
  argv: readonly string[],
  build: BuildInfo = BUILD_INFO,
  options: RunOptions = {},
): Promise<number> {
  const args = parseArgs(argv);
  const name = build.flavor.command;

  if (flagBoolean(args.flags, "version")) {
    process.stdout.write(`${name} ${build.version}\n`);
    return 0;
  }
  if (!args.command || flagBoolean(args.flags, "help")) {
    process.stdout.write(usage(build));
    return args.command ? 0 : 1;
  }

  const command = COMMANDS[args.command as keyof typeof COMMANDS];
  if (!command) {
    process.stderr.write(`${name}: unknown command "${args.command}"\n\n${usage(build)}`);
    return 1;
  }

  const reporter = createReporter({
    command: name,
    quiet: flagBoolean(args.flags, "quiet"),
    // A long-running watch is read as a log; a one-shot command is read as output.
    timestamps: args.command === "watch",
  });

  try {
    const context = await createContext(args, reporter, build);
    return await command(context, options);
  } catch (error) {
    if (error instanceof LocalVaultClaimError) {
      reporter.error(error.reason);
      reporter.warn(`  folder: ${error.path}`);
      return 1;
    }
    // The floor met outside a sync pass — `enroll`'s redeem. Fail fast, with the way out.
    if (error instanceof FatalBackendError && error.reason === "client-too-old") {
      reporter.error(error.message);
      reporter.warn(updateAdvice(build.flavor));
      return 1;
    }
    reporter.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

