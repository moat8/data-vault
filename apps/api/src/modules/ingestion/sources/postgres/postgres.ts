import { postgresInstructions } from "./instructions.js";
import { defineSourcePlugin } from "../../source-plugin.js";
import { browsePostgres } from "./browse.js";
import { POSTGRES_NODE_SETTING_KEYS, POSTGRES_SOURCE_TYPE, postgresConfigSchema } from "./config.js";
import { classifyPostgresError } from "./errors.js";
import { postgresExtractor } from "./extractor.js";
import { postgresProviderAccount } from "./identity.js";
import { POSTGRES_INSTALL } from "./install.js";
import { normalizePostgresEntity } from "./normalizer.js";

export { POSTGRES_SOURCE_TYPE } from "./config.js";

/**
 * **PostgreSQL as a Source**  — a database reached through a login the
 * person creates, exported as the first rows of each relation they pick.
 *
 * Every slot of §1 is declared. so the plugin passes every boot tooth and a database connects. the Owner picks relations and their order from the browse tree. and a read
 * lands each selected relation as its rows and a summary.
 *
 * ## The four slots that decide how it connects
 *
 * - `authKind` `directConn`: not renewable, no hosts, no scopes, no revocation. `connectVia` answers
 *   `direct_connection`, so the catalog offers the database form.
 * - `providerAccount` answers the route, the login role and `<database> @ <host>` from `target()` plus
 *   one statement.
 * - `budget`: 600 statements a minute per route, a burst of 20 — one `directConn` declaration, no
 *   `maxInFlight` (one statement in flight per session is structural), 20 ≥ 4 × 1, 80 ≤ 600.
 * - `display`: no `disconnectNote` — the registry refuses one outside `pushOnly`, and the dialog's two
 *   generic clauses are true here; the words about dropping the role are the web's, for this connect
 *   path (§8.7, §17 C17).
 */
export const postgresSource = defineSourcePlugin({
  sourceType: POSTGRES_SOURCE_TYPE,
  display: {
    name: "PostgreSQL",
    blurb: "The first rows of each table you pick, as CSV with a summary of its columns.",
    install: POSTGRES_INSTALL,
    // §12.5: the edit form is the repair, and saving it is the diagnosis.
    repairNote: "Moat8 can no longer get into this database. Save to see why, or enter a new password.",
  },
  authKind: { kind: "directConn", driver: "postgres" },
  configSchema: postgresConfigSchema,
  // Two entries per relation; one file per fetch (§10.1, §10.6).
  extractor: postgresExtractor,
  instructions: postgresInstructions,
  normalizer: normalizePostgresEntity,
  // ⚑ A census, never a record cursor (§10.1); `byObject` is forced by it.
  enumeration: { kind: "census" },
  prepare: "byObject",
  errorClassifier: classifyPostgresError,
  budget: { postgres: { quota: "postgres", capacity: 20, refillPerMinute: 600, costPerCall: 1 } },
  providerAccount: postgresProviderAccount,
  // The schema → relation tree with a sort column and direction per relation (§9.3, §9.4).
  selection: {
    browse: browsePostgres,
    nodeSettingKeys: POSTGRES_NODE_SETTING_KEYS,
  },
  // ⚑ `max(15 min, 10 × the last pass)` (§10.4).
  minReadInterval: { floorMs: 900_000, passMultiple: 10 },
  longReads: false,
  experimental: false,
});
