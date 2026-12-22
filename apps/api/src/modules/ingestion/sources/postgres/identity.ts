import { POSTGRES_MINIMUM_MAJOR_VERSION } from "@moat8/contract";
import type { ProviderAccount } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import { SqlProbeRefusal } from "../../sql-probe-refusal.js";
import { PROBE_STATEMENT } from "./catalog-sql.js";
import { accountNameOf, routeOf } from "./route.js";

/** `server_version_num` of the oldest server read: 12 → `120000` (§17 C10). */
const MINIMUM_SERVER_VERSION_NUM = POSTGRES_MINIMUM_MAJOR_VERSION * 10_000;

/**
 * **Which route this login reaches, and as whom**  — the plugin's
 * `providerAccount`, which runs at the probe only, on the session opened from the pasted document.
 *
 * - `account` is the route, from `session.sql().target()` — what the person typed, never what the
 *   server says about itself;
 * - `credentialOwner` is the login role, `current_user` as the session reports it: a reconnect as a
 *   narrower role would have reconciliation retire everything it no longer sees;
 * - `accountName` names the Connection `<database> @ <host>`.
 *
 * One statement answers the role, the version and whether anything is readable. The version is judged
 * first: a server below PostgreSQL 12 is refused `server_too_old` whatever it can read (§17 C10), and
 * a role that reads nothing is refused `nothing_readable` before anything is written.
 */
export async function postgresProviderAccount(session: SourceSession): Promise<ProviderAccount> {
  const sql = session.sql();
  const target = sql.target();
  const [row] = await sql.query(PROBE_STATEMENT);
  const version = Number(row?.server_version_num);
  if (!Number.isInteger(version) || version < MINIMUM_SERVER_VERSION_NUM) throw new SqlProbeRefusal("server_too_old");
  if (row?.readable !== "t") throw new SqlProbeRefusal("nothing_readable");
  const role = row.role;
  // An empty owner would disable the reconnect guard; a server that names no role is not a login.
  if (!role) throw new Error("the server named no role for this login");
  return { account: routeOf(target), credentialOwner: role, accountName: accountNameOf(target) };
}
