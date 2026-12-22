/**
 * **How a worker finds the fork, and what it is allowed to know about it**.
 *
 * Vendored here as a git
 * submodule pinned by gitlink  rather than edited in place. so a
 * worker that runs one of its Source classes still has to be *told* where its checkout is. That is
 * one path and one interpreter, and both are resolved **here**, on our side, and passed on the
 * spawn — not discovered by the worker, which has no environment but the one we build for it
 * [`worker-channel.ts`, "why the environment is empty unless a caller fills it"].
 *
 * ## The two things a caller supplies
 *
 * - **`backendDir`** — the fork's `backend/` directory: the one that holds the `airweave` package.
 *   It crosses as `MOAT8_AIRWEAVE_BACKEND`, and `python/moat8_source_worker/sources/vendored.py`
 *   is the only thing that reads it. Absent, that module registers no Sources at all, so a job
 *   naming `linear` is answered *the worker has no Source named 'linear'* — a sentence, rather than
 *   somebody else's import traceback.
 * - **The interpreter** — `VendoredWorkerOptions.python`, which must be the fork's own environment
 *   (`<backendDir>/.venv/bin/python`). The fork pins `>=3.13,<3.14` and brings four dependencies of
 *   its own. the worker package itself has none.
 *
 * ## ⚠ The eight variables, and why they are hard-coded placeholders
 *
 * Importing *any* Source class instantiates the vendor's settings object — their logger builds one
 * at module import — and `pydantic-settings` validates eight variables before it will construct,
 * two of them for a minimum length. **None of them is a credential and none of them is used**: no
 * connection is opened, no key is read, and the Postgres host is deliberately a name that cannot
 * resolve.
 *
 * They are written here as fixed placeholders rather than read from this server's environment, and
 * that is the point rather than laziness. This process's environment holds
 * `CREDENTIAL_ENCRYPTION_KEY`, `GOOGLE_SOURCE_CLIENT_SECRET`, `DATABASE_URL` and `SESSION_SECRET`;
 * a `POSTGRES_PASSWORD` forwarded "because the vendor asks for one" is a real password handed to
 * fifty-odd thousand lines we did not write, and `ENCRYPTION_KEY` is one letter away from being the
 * key that decrypts every Credential we hold.
 *
 * ⚠⚠ **Keeping them out of the worker's environment does not keep them out of its reach**. The worker runs as the api's uid and can read
 * `/proc/1/environ`, where every one of those secrets is; `ctypes` still reaches `socket(2)`. The
 * interception that stands in the way is Python-level (`sandbox.py`); kernel confinement is a later
 * effort, and this build ships without it.
 */

/** The variable naming the fork's `backend/` directory. `sources/vendored.py` names it identically. */
export const AIRWEAVE_BACKEND_ENV = "MOAT8_AIRWEAVE_BACKEND";

/**
 * The eight non-secret variables the vendor's settings object validates at import time.
 *
 * ⚠ `STATE_SECRET` and `SVIX_JWT_SECRET` carry a `>= 32` length validator, which is the only reason
 * the padding is what it is. Their names are the vendor's; their values are ours and mean nothing.
 * The list is the fork's own — `backend/README.md` there states it beside a working invocation.
 */
export const VENDOR_SETTINGS_ENV: Readonly<Record<string, string>> = {
  FIRST_SUPERUSER: "moat8-worker@invalid",
  FIRST_SUPERUSER_PASSWORD: "not-a-password-nothing-reads-this",
  ENCRYPTION_KEY: "not-a-key-the-fork-holds-no-credential",
  STATE_SECRET: "not-a-secret-and-thirty-two-characters-long",
  POSTGRES_HOST: "unreachable.invalid",
  POSTGRES_USER: "moat8-worker",
  POSTGRES_PASSWORD: "not-a-password-there-is-no-database",
  SVIX_JWT_SECRET: "not-a-secret-and-thirty-two-characters-long",
};

/**
 * The child's environment for a read that runs a forked Source: the fork's location, the eight
 * placeholders, and nothing else.
 *
 * A caller adds `PATH` only when it passes a bare interpreter name — see `forkInterpreter`, which
 * is why a real read does not need one.
 */
export function forkEnvironment(backendDir: string): Record<string, string> {
  return { ...VENDOR_SETTINGS_ENV, [AIRWEAVE_BACKEND_ENV]: backendDir };
}

/**
 * The interpreter that goes with a checkout: the fork's own virtual environment.
 *
 * Absolute, so it resolves with no `PATH` at all — which is exactly the state the channel leaves a
 * worker's environment in unless somebody fills it.
 */
export function forkInterpreter(backendDir: string): string {
  return `${backendDir.replace(/\/+$/, "")}/.venv/bin/python`;
}
