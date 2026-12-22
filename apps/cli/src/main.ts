#!/usr/bin/env node
import { BUILD_INFO } from "./build-info.js";
import { run } from "./index.js";
import { UPDATED_EXIT_CODE } from "./service/plan.js";

/**
 * The executable entry point, kept separate from `index.ts` so the command surface can be
 * imported and tested without a process ever exiting.
 *
 * No top-level `await`: this file is also the entry the single-executable build bundles to
 * CommonJS, which has no such thing.
 */
void run(process.argv.slice(2)).then(
  (code) => {
    // After a swap the new binary is in place and nothing of this process may linger: a drain that
    // missed its deadline can leave an aborted loop holding the event loop open, and the service
    // manager starts the new binary only once this one has gone.
    if (code === UPDATED_EXIT_CODE) process.exit(code);
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(`${BUILD_INFO.flavor.command}: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  },
);
