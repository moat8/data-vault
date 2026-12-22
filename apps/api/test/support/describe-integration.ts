import { describe } from "vitest";
import { hasBastion } from "./bastion.js";
import { hasCustomerServer } from "./customer-database.js";
import { hasDatabaseUrl } from "./integration-env.js";

/**
 * Every integration test file wraps its top-level suite in this instead of vitest's own
 * `describe`.
 *
 * Under `docker compose -f docker-compose.dev.yml up`, `DATABASE_URL` is set and this is exactly
 * `describe` — every test runs for real. Without it, the suite is `describe.skip`: vitest reports
 * every test in it as **skipped**, which shows up in the run summary rather than vanishing from
 * it. The "loud" part of the loud skip is `global-setup.ts`'s banner, printed once for the whole
 * run (and, when `CI=true`, thrown as a hard failure instead) — this constant is what keeps each
 * individual file's skip visible in the reporter rather than just silently not matching a glob.
 */
// The annotation is what lets this type be written down at all: inferred, it reaches into vitest
// internals (`SuiteCollectorCallable`, `TestEachFunction`) that the package does not export, and a
// name nothing can spell is a name `tsc` refuses to put in a declaration. `typeof describe.skip` is
// the narrower of the two arms — `describe` itself carries `skipIf`/`runIf` on top of it — so it is
// the honest thing to promise: every caller here spells `describeIntegration("…", () => …)` and
// none of them chains.
export const describeIntegration: typeof describe.skip = hasDatabaseUrl() ? describe : describe.skip;

/**
 * The same, for a suite that reads the **customer PostgreSQL** as well [postgres-connector spec,
 * Testing Decisions]: skipped — and bannered once by `global-setup.ts` — when the global setup could
 * not reach that server and prepare its TLS.
 */
export const describeCustomerDatabase: typeof describe.skip = hasDatabaseUrl() && hasCustomerServer() ? describe : describe.skip;

/**
 * The same, for a suite that dials the customer PostgreSQL **through the OpenSSH bastion** as well: skipped — and bannered once by `global-setup.ts` — when the bastion does not answer.
 */
export const describeBastion: typeof describe.skip =
  hasDatabaseUrl() && hasCustomerServer() && hasBastion() ? describe : describe.skip;
