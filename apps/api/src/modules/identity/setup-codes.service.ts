import { randomBytes, randomInt } from "node:crypto";
import { AccountPlanService } from "../billing/access.service.js";
import { Injectable, Optional } from "@nestjs/common";
import { and, eq, isNull } from "drizzle-orm";
import type { DbExecutor } from "../../platform/db/database.js";
import { applicationAuthorizations, platformApplications } from "../platform/platform.table.js";
import { DatabaseService } from "../../platform/db/database.module.js";
import type { ConnectionScope } from "../../platform/db/scope/connection-scope.js";
import { parseConnectionScope } from "../../platform/db/scope/connection-scope.js";
import { type FileFilters, parseFileFilters } from "../../platform/db/scope/file-filter.js";
import { mintVaultScopeForResolvedPrincipal } from "../../platform/db/scope/vault-scope.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { ApiError } from "../../platform/http/api-error.js";
import type { DeviceClientReport } from "../../platform/http/principal.js";
import { sha256Hex } from "./credential-hash.js";
import { DevicesRepository } from "./devices.repository.js";
import { SetupCodesRepository } from "./setup-codes.repository.js";
import { SetupCodeCredentialsRepository } from "./unscoped/setup-code-credentials.repository.js";

/**
 * **Enrollment**: the dashboard mints a Setup code, a Device redeems it once for its own
 * bearer token, and the token is shown once and never again.
 *
 * The two halves are here together because they are one credential's life. What separates them is
 * who may perform them, and that is enforced elsewhere and deliberately: minting is behind the
 * session guard **and** behind step-up, while redeeming is `@Public()` because the code
 * *is* the credential.
 */

/** Twelve characters. Long enough that guessing is hopeless, short enough to read aloud. */
export const SETUP_CODE_LENGTH = 12;

/** Twenty-four hours. One number, one place. */
export const SETUP_CODE_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Crockford-style: no `I`, `L`, `O`, `U`, `0` or `1`, so a code read off a screen and typed into a
 * terminal cannot be lost to a character that looks like another one. 30 symbols over 12 positions
 * is ~59 bits — and unlike a password there is nothing to guess *offline*, since a wrong code is
 * indistinguishable from an unknown one and the row it would match expires in a day.
 *
 * That journey — dashboard to keyboard, usually through somebody's short-term memory — is also why
 * the code is *shown* as `M8-4F2K-9QX7-K4TP` rather than as twelve unbroken characters. Four is
 * about as much as a person carries between glancing up and typing, and the `M8` prefix is what
 * makes the code recognisable as one in a chat log or a screenshot. Neither is part of the
 * credential: what `SETUP_CODE_LENGTH` counts and what `sha256` sees is still the bare twelve.
 */
const SETUP_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789";

/** The two characters a code wears on screen and never in the database. See `formatSetupCode`. */
const SETUP_CODE_DISPLAY_PREFIX = "M8";

/** Same size as the session cookie's: 48 random bytes, stored only as a hash. */
const DEVICE_TOKEN_BYTES = 48;

export interface MintedSetupCode {
  /**
   * The plaintext in its display form (`M8-4F2K-9QX7-K4TP`), returned **once**. It is not stored and
   * cannot be recovered — only the canonical twelve behind it were ever hashed.
   */
  readonly code: string;
  readonly expiresAt: Date;
  readonly sources: ConnectionScope;
}

export interface RedeemedDevice {
  /** The Device's bearer token, plaintext, returned **once**. */
  readonly accessToken: string;
  readonly vaultId: string;
  readonly deviceId: string;
}

/**
 * Canonical twelve → what the person actually sees and retypes. The display form lives between the
 * dashboard and a keyboard and nowhere else: nothing stores it, nothing hashes it, and
 * `normaliseSetupCode` takes it apart again on the way back in. Changing the grouping tomorrow would
 * therefore invalidate no code already on somebody's screen.
 */
export function formatSetupCode(canonical: string): string {
  return `${SETUP_CODE_DISPLAY_PREFIX}-${canonical.slice(0, 4)}-${canonical.slice(4, 8)}-${canonical.slice(8)}`;
}

/**
 * What a person typed, reduced to what was minted. Everything outside `[0-9A-Z]` is dropped rather
 * than rejected — the display hyphens, the spaces a reader adds, the newline a paste brings with it
 * — because a code is read aloud and transcribed, and a redeem that fails on a space is a support
 * ticket, not a security control. Case goes the same way: the alphabet is upper-case, so lower-case
 * input is a transcription artefact and never a different code.
 *
 * **The prefix comes off only when the length proves it is a prefix.** `M` and `8` are both members
 * of the alphabet, so roughly one canonical code in 900 legitimately begins with `M8`; stripping on
 * `startsWith` alone would quietly shorten those to ten characters and make them permanently
 * unredeemable — a bug that reproduces once a fortnight and never in a test that mints one code.
 * Fourteen characters is a display form and has a prefix to lose; twelve is already canonical. The
 * prototype settles this the same way (`server/device-codes.js`).
 *
 * What is deliberately *not* ported from the prototype is its look-alike repair (`I`/`L` → `1`,
 * `O` → `0`). That mapping is sound there because its alphabet is full Crockford base32 and contains
 * `0` and `1` to land on. Ours excludes `0`, `1`, `I`, `L`, `O` and `U` outright, so there is nothing
 * to repair: a code cannot contain the characters being repaired *from*, and the repair could only
 * manufacture characters no minted code contains. It would turn a typo that fails into a different
 * typo that also fails, one hash later.
 */
export function normaliseSetupCode(input: string): string {
  const compact = input.toUpperCase().replaceAll(/[^0-9A-Z]/g, "");
  const prefixed = compact.length === SETUP_CODE_DISPLAY_PREFIX.length + SETUP_CODE_LENGTH;
  return prefixed && compact.startsWith(SETUP_CODE_DISPLAY_PREFIX)
    ? compact.slice(SETUP_CODE_DISPLAY_PREFIX.length)
    : compact;
}

function generateSetupCode(): string {
  let code = "";
  for (let index = 0; index < SETUP_CODE_LENGTH; index += 1) {
    // `randomInt` is rejection-sampled by Node, so a 30-symbol alphabet stays uniform. A
    // `% alphabet.length` over random bytes would not be.
    code += SETUP_CODE_ALPHABET[randomInt(0, SETUP_CODE_ALPHABET.length)];
  }
  return code;
}

@Injectable()
export class SetupCodesService {
  readonly #database: DatabaseService;

  constructor(database: DatabaseService, @Optional() private readonly access?: AccountPlanService) {
    this.#database = database;
  }

  /**
   * Mints a code for one Vault. The scope comes from the guard's `VaultScope` and the Source list
   * from the request — the *tenant* is never request input, the *subset within that tenant* is.
   */
  async mint(
    scope: VaultScope,
    deviceName: string | null,
    sources: ConnectionScope,
    fileFilters: FileFilters,
    applicationAuthorizationId?: string,
  ): Promise<MintedSetupCode> {
    return this.#database.db.transaction(async tx => {
      if (applicationAuthorizationId) {
        const authorization = await liveAuthorization(tx, applicationAuthorizationId, scope.vaultId);
        if (!authorization) throw new ApiError(401, "unauthorized", "Application authorization is no longer active");
        await this.access?.assertNotDeleting(authorization.accountId, tx);
      }
      await this.access?.assertVault(scope.vaultId, tx);
      const canonical = generateSetupCode();
      const expiresAt = new Date(Date.now() + SETUP_CODE_TTL_MS);

      await new SetupCodesRepository(tx).create(scope, {
        kind: applicationAuthorizationId ? "application" : "standard",
        applicationAuthorizationId: applicationAuthorizationId ?? null,
        // **The canonical form is the credential.** The stored hash never sees the prefix or the
        // hyphens, which is what lets `redeem` accept the display form and the bare twelve alike
        // without either one being a second secret.
        codeSha256: sha256Hex(canonical),
        deviceName,
        sources,
        fileFilters: Object.keys(fileFilters).length === 0 ? null : fileFilters,
        expiresAt,
      });

      return { code: formatSetupCode(canonical), expiresAt, sources };
    });
  }

  /**
   * Redeems a code for a Device token, **exactly once**.
   *
   * ## One refusal for every failure, and that is the feature
   *
   * A code that never existed, a code that expired, a code someone already redeemed, a code the
   * person cancelled from the dashboard and a code whose stored scope no longer parses all produce
   * the identical `401`. The redeem endpoint is unauthenticated, so telling the caller *which* of
   * those happened would tell a stranger whether a code exists — the enumeration oracle that makes a
   * 12-character credential worth guessing at.
   *
   * ## The transaction, and the race it settles
   *
   * Creating the Device and spending the code are one transaction. `spend` is a conditional
   * `update … where redeemed_at is null and cancelled_at is null`, so of two redemptions in flight
   * the second finds nothing to spend and its whole transaction rolls back — including the Device row
   * it had already inserted. The same predicate settles the other race: a *Cancel* that commits after
   * the read below and before this write wins, and the redemption rolls back. "Single use" and "a
   * cancelled code is dead" are therefore properties of the database rather than of a
   * check-then-write window.
   */
  async redeem(input: {
    readonly code: string;
    readonly deviceName: string;
    readonly client: DeviceClientReport;
  }): Promise<RedeemedDevice> {
    const codeSha256 = sha256Hex(normaliseSetupCode(input.code));
    const now = new Date();

    return await this.#database.db.transaction(async (tx) => {
      const credentials = new SetupCodeCredentialsRepository(tx);
      let credential = await credentials.findByCodeHash(codeSha256);
      if (credential?.applicationAuthorizationId) {
        const authorization = await liveAuthorization(tx, credential.applicationAuthorizationId, credential.vaultId);
        if (!authorization) throw refused();
        await this.access?.assertNotDeleting(authorization.accountId, tx);
        credential = await credentials.findByCodeHash(codeSha256);
      }
      if (!credential) throw refused();
      if (credential.redeemedAt !== null) throw refused();
      if (credential.cancelledAt !== null) throw refused();
      if (credential.expiresAt.getTime() <= now.getTime()) throw refused();

      // Fail closed on a scope that does not parse: a row edited by hand, or written
      // before a rule tightened, denies rather than being trusted because it is already stored.
      const sources = parseConnectionScope(credential.sources);
      if (!sources) throw refused();
      const fileFilters = parseFileFilters(credential.fileFilters);
      if (!fileFilters) throw refused();

      // **The scope comes from the credential and from nowhere else**. The request
      // body carries a name and a code; it does not carry, and cannot influence, the Vault.
      const scope = mintVaultScopeForResolvedPrincipal({ kind: "setup-code", vaultId: credential.vaultId });

      await this.access?.assertVault(credential.vaultId, tx);
      const accessToken = randomBytes(DEVICE_TOKEN_BYTES).toString("base64url");
      const device = await new DevicesRepository(tx).create(scope, {
        kind: credential.kind,
        applicationAuthorizationId: credential.applicationAuthorizationId,
        // The person's name from the dashboard wins; without one, use the client's own.
        name: credential.deviceName ?? input.deviceName,
        client: input.client,
        tokenSha256: sha256Hex(accessToken),
        // The Device inherits the Setup code's scope  — it cannot ask for more,
        // because nothing in the request is consulted here.
        sources,
        fileFilters: Object.keys(fileFilters).length === 0 ? null : fileFilters,
      });

      const spent = await new SetupCodesRepository(tx).spend(scope, {
        setupCodeId: credential.setupCodeId,
        deviceId: device.id,
        at: now,
      });
      if (!spent) throw refused();

      return { accessToken, vaultId: credential.vaultId, deviceId: device.id };
    });
  }
}

async function liveAuthorization(db: DbExecutor, id: string, vaultId: string) {
  const [reference] = await db.select({applicationId: applicationAuthorizations.applicationId}).from(applicationAuthorizations).where(eq(applicationAuthorizations.id, id));
  if (!reference) return undefined;
  const [app] = await db.select({disabledAt: platformApplications.disabledAt}).from(platformApplications).where(eq(platformApplications.id, reference.applicationId)).for("update");
  if (!app || app.disabledAt) return undefined;
  const [authorization] = await db.select({accountId: applicationAuthorizations.accountId}).from(applicationAuthorizations).where(and(eq(applicationAuthorizations.id, id), eq(applicationAuthorizations.vaultId, vaultId), isNull(applicationAuthorizations.revokedAt)));
  return authorization;
}

function refused(): ApiError {
  return new ApiError(401, "unauthorized", "The setup code could not be redeemed");
}
