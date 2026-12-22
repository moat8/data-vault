import "reflect-metadata";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { INestApplicationContext } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module.js";
import { ConnectionLifecycleService } from "./modules/connections/connection-lifecycle.service.js";
import { vaults } from "./modules/identity/vaults.table.js";
import { FIXTURE_SOURCE_TYPE } from "./modules/ingestion/sources/fixture-source.js";
import { ConfigService } from "./platform/config/config.service.js";
import { DatabaseService } from "./platform/db/database.module.js";
import { newUuidV7 } from "./platform/db/uuid.js";
import { mintVaultScopeForSeed } from "./platform/db/scope/vault-scope.seed.js";
import type { VaultScope } from "./platform/db/scope/vault-scope.js";

/**
 * **The development seed: one Fixture Connection, created at the service layer**.
 *
 * Pass 1 of the dashboard ships without the route that makes a Connection exist: connecting is
 * `google-integrations`' half, and **the Fixture cannot be connected either** — it has no provider,
 * but it still needs that route. A real pass-1 deploy therefore renders an empty Sources screen.
 * This is what gives it something to look at.
 *
 * Two jobs, and they are the same code path:
 *
 * 1. A developer running `pnpm --filter @moat8/api seed` gets a non-empty Sources screen.
 * 2. `apps/web`'s browser walk gets the Connection its claim is about — `browser-host.ts` runs
 *    **this command**, with a `--vault` and a `--directory`, rather than reaching for
 *    {@link seedFixtureConnection} itself. One creation path, exercised by the browser suite and by
 *    a person in exactly the same way.
 *
 * ## A script, not a dev-only route, and not a `SEED_*` environment variable
 *
 * A `POST /dev/connections` would be a **second creation path** that outlives its excuse: pass 2
 * lands the real one and the dev route stays, because nothing ever deletes a route that still
 * works. A script is deleted by deleting a file. Rejected for the same reason: seeding on api boot
 * behind a flag, which would make "was this Connection created by a person or by a boot?"
 * unanswerable from the row.
 *
 * **It is not a forbidden user seed.** That rule is about *users* — accounts, sessions,
 * credentials that let somebody in — and there is none of that here: the Account and its Vault are
 * still only ever created by a real Google sign-in. This seeds a Connection against a Vault that
 * already exists, through `ConnectionLifecycleService`, which is the production state machine.
 *
 * ## The day pass 2 lands, this stops being load-bearing
 *
 * The browser walk connects through the UI instead, and the one line it deletes is the
 * `runEntrypoint("main.seed.js", …)` call in `apps/api/test/support/browser-host.ts`. Nothing else
 * moves: this file stays as the development convenience it also is. {@link seedFixtureConnection}
 * is exported anyway, because it is the unit `test/integration/seed-fixture-connection.test.ts`
 * asserts over — a `main()` that only exists as a subprocess is a `main()` nothing can check.
 *
 * Run it — **after `pnpm build`**, and that is not an oversight:
 *
 *     pnpm --filter @moat8/api seed                    # the only Vault, a temp directory of notes
 *     pnpm --filter @moat8/api seed -- --vault <uuid> --directory ~/notes
 *
 * The script is `node dist/main.seed.js`, where `migrate` and `openapi` are `tsx src/…`. The
 * difference is that this one builds a **DI container**: Nest resolves constructor parameters from
 * `design:paramtypes`, esbuild does not emit that metadata, and tsx transpiles with esbuild — so
 * under tsx the first guard fails to resolve and the boot dies with an error about `Reflector`.
 * The other two never construct a container, which is why nobody had noticed. Running from `dist/`
 * is also how `main.migrate.ts`'s own comment says a deployment runs these.
 *
 * Exit codes are the interface, as `main.migrate.ts` has them: `0` seeded (or already seeded), `1`
 * refused or failed.
 */

/**
 * What the card says. A **person's** words, not a slug.
 */
export const SEEDED_FIXTURE_DISPLAY_NAME = "Local samples";

/**
 * The two notes written into an empty seed directory, so a developer who supplied no directory of
 * their own still gets files rather than an empty read.
 *
 * The Fixture ships no sample files of its own (`fixture-source.ts`: `tsc -b` copies no assets into
 * `dist/`), so whoever turns the flag on supplies the directory. This supplies one when nobody did.
 */
const SAMPLE_NOTES: ReadonlyArray<readonly [string, string]> = [
  ["welcome.md", "# Welcome\n\nThis file was written by the development seed, not by a provider.\n"],
  ["second-note.md", "# A second note\n\nTwo files, so a file count is not the number one.\n"],
];

export interface SeedFixtureConnectionOptions {
  /** The directory the Fixture Source reads. Created, and filled with {@link SAMPLE_NOTES} if empty. */
  readonly directory: string;
  /** What the seeded Connection's account is called — the Fixture's provider names none. */
  readonly typedName?: string;
}

export interface SeededFixtureConnection {
  readonly connectionId: string;
  /** `false` when a Fixture Connection was already there — the seed is idempotent, not additive. */
  readonly created: boolean;
  readonly directory: string;
}

/**
 * **The one function this file exists for**, and the thing the browser host calls.
 *
 * It goes through `ConnectionLifecycleService.createAndConnect` rather than
 * `ConnectionsRepository.create`, because that is the method the pasted-token connect route calls
 * and it is what binds a provider account and attaches a credential in one transaction. Seeding an
 * `active` row directly would skip the state machine and produce a Connection no production path can
 * produce.
 *
 * ⚠ **It was `beginConnect` → `completeConnect`, and the pair had a crash gap**. Two
 * calls meant two transactions, so an interrupted seed left a `connecting` Fixture row that no sweep
 * would ever find — the sweep walks `oauth_states`, and a seed writes none. Once the second creation
 * path existed, *"the seed should call the same method"* stopped being tidiness: the seed is now that
 * route with the arguments filled in, rather than a second way to make a Connection.
 *
 * **The credential is one the Extractor never obtains and the transport never sends.** The Fixture
 * carries an `apiKey` because `SourceRuntime.read` refuses an `active` Connection with nothing
 * attached, and its `apiHosts` is empty so any request at all would be refused by the transport's
 * allowlist — see `fixture-source.ts` for the whole argument.
 *
 * **Idempotent.** A second run finds the Connection from the first and returns it. Rejected:
 * creating one per run, which would give a developer a Sources screen that grows every time they
 * reach for the seed, and would make the browser walk's "one card" assertion a lie on the second
 * run against a stack that was not reset.
 */
export async function seedFixtureConnection(
  lifecycle: ConnectionLifecycleService,
  scope: VaultScope,
  options: SeedFixtureConnectionOptions,
): Promise<SeededFixtureConnection> {
  const directory = await ensureSeedDirectory(resolve(options.directory));

  const existing = (await lifecycle.list(scope)).find(
    (row) => row.sourceType === FIXTURE_SOURCE_TYPE && row.state !== "disconnected",
  );
  if (existing) return { connectionId: existing.id, created: false, directory };

  const created = await lifecycle.createAndConnect(scope, {
    // Minted here because the route that shares this method mints it before its probe.
    // The seed has no probe — the Fixture's `providerAccount` names the directory without I/O — so
    // this is simply the id the row will carry.
    connectionId: newUuidV7(),
    sourceType: FIXTURE_SOURCE_TYPE,
    typedName: options.typedName ?? SEEDED_FIXTURE_DISPLAY_NAME,
    // The Fixture's `providerAccount` answers no name, and its paths carry none, so the typed name
    // above is the whole of this row's `account_label`.
    accountName: null,
    nameEntersPath: false,
    config: { directory },
    // The filesystem is this Source's "provider" and the directory is the account within it
    // [`fixture-source.ts`]. It is not readable, so the card's
    // second line is the typed name above, never this path.
    providerAccountId: directory,
    // `null` and declared: the Fixture's "provider" is a directory, which has no principal inside
    // it. Required rather than optional, so a seed cannot forget a guard input.
    credentialOwnerId: null,
    credential: { kind: "apiKey", secret: JSON.stringify({ accessToken: "the-fixture-never-sends-this" }) },
  });

  return { connectionId: created.id, created: true, directory };
}

/** Creates the directory if it is missing, and fills it with two notes if it is empty. */
async function ensureSeedDirectory(directory: string): Promise<string> {
  await mkdir(directory, { recursive: true });
  if ((await readdir(directory)).length > 0) return directory;
  for (const [name, contents] of SAMPLE_NOTES) await writeFile(join(directory, name), contents, "utf8");
  return directory;
}

/** Where the seed reads from when nobody said. Not in the repository: the Fixture reads a *machine*. */
export function defaultSeedDirectory(): string {
  return join(tmpdir(), "moat8-fixture-source");
}

interface SeedArgs {
  readonly vaultId: string | undefined;
  readonly directory: string;
}

/** `--vault <uuid>` and `--directory <path>`. Small enough that a parser dependency would be the cost. */
export function parseSeedArgs(argv: readonly string[]): SeedArgs {
  let vaultId: string | undefined;
  let directory = defaultSeedDirectory();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    const value = argv[index + 1];
    if (token === "--vault" && value !== undefined) vaultId = value;
    if (token === "--directory" && value !== undefined) directory = value;
  }
  return { vaultId, directory };
}

/**
 * Finds the Vault to seed.
 *
 * With `--vault` it is the caller's; without, it is **the only one**, and two is an error rather
 * than a guess — a developer with two Accounts on one stack should say which, and a seed that
 * picked one would put a Connection on a screen they are not looking at.
 *
 * The query is written here rather than as a `VaultsRepository.listAll()`, and that is the decision:
 * a production repository does not grow a method whose only caller is a development script, because
 * the method would then be reachable from everything else too. Rejected: adding `listAll()` beside
 * `findFirstByAccountId`, which widens the production surface for a convenience.
 */
async function resolveVaultId(app: INestApplicationContext, requested: string | undefined): Promise<string> {
  if (requested !== undefined) return requested;

  const rows = await app.get(DatabaseService).db.select({ id: vaults.id }).from(vaults).limit(2);
  const only = rows[0]?.id;
  if (rows.length === 0 || only === undefined) {
    throw new Error(
      "seed: there is no Vault to seed. Sign in to the dashboard once — a Vault is created by a real " +
        "Google sign-in and by nothing else — then run the seed again.",
    );
  }
  if (rows.length > 1) {
    throw new Error("seed: this database holds more than one Vault. Say which: --vault <uuid>.");
  }
  return only;
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const { vaultId: requestedVaultId, directory } = parseSeedArgs(argv);

  const app = await NestFactory.createApplicationContext(AppModule, { logger: ["error", "warn"] });
  try {
    const { isDevelopment, fixtureSourceEnabled } = app.get(ConfigService).config;
    if (!isDevelopment) {
      // The Fixture Source is refused outside development by `platform/config`, so a Connection
      // seeded on a production stack would be a card whose Source no process registers: unreadable,
      // and `/account` would honestly report it as not read-only forever.
      throw new Error("seed: refused outside development — the Fixture Source does not exist there.");
    }

    const vaultId = await resolveVaultId(app, requestedVaultId);
    const scope = mintVaultScopeForSeed({ vaultId, reason: "fixture-connection" });

    const seeded = await seedFixtureConnection(app.get(ConnectionLifecycleService), scope, { directory });

    console.log(
      seeded.created
        ? `seed: created a ${FIXTURE_SOURCE_TYPE} Connection in vault ${vaultId}, reading ${seeded.directory}`
        : `seed: vault ${vaultId} already has a ${FIXTURE_SOURCE_TYPE} Connection — nothing to do`,
    );
    if (!fixtureSourceEnabled) {
      console.warn(
        "seed: FIXTURE_SOURCE_ENABLED is not set in *this* process. The Connection exists either way, but the " +
          "api and worker processes must have the flag on or nothing will ever read it.",
      );
    }
  } finally {
    await app.close();
  }
}

// Guarded so the browser host can import `seedFixtureConnection` without running a CLI; the same
// shape as the other entrypoints.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
