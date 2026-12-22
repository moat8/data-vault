import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";

/**
 * **The help assistant's internal role gets its own read-only database login**.
 *
 * It answers two reads, so it may `SELECT` exactly the columns those reads name
 * (`assistant-status.repository.ts`, `asker-email.repository.ts`) and nothing else: no other column of
 * these tables (`connections.cursor`, `config`, `notices`; `devices.ip`, client details), no other
 * table, no write, no DDL. Granted per column, so a `select *` is a permission error, and the role's
 * boot probe (`main.assistant.ts`) refuses to start if a grant here falls behind a read there.
 *
 * What every login gets through `PUBLIC` is taken away too: temporary tables, and the server-side
 * large-object functions that create or write — each a place to put data that no grant above names.
 * The app's owner login is a superuser, so neither revocation reaches it.
 *
 * Run by the one-shot compose service `assistant-db-role` as the app's owner login, after `migrate`
 * and before `assistant-api` starts; idempotent, so every deploy re-asserts the same grants and the
 * password from Secret Manager (a rotation is a new secret version and a deploy). The password goes
 * to Postgres as a SCRAM verifier computed here, never as text a statement log could keep.
 */

export const ASSISTANT_DB_ROLE = "moat8_assistant";

/** The login's `CONNECTION LIMIT`; the role's own pool (`main.assistant.ts`) stays well under it. */
export const ASSISTANT_DB_CONNECTION_LIMIT = 10;

/** Every column the role may read, by table. The whole of its privilege. */
export const ASSISTANT_DB_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  connections: ["id", "vault_id", "source_type", "state", "last_read_at", "last_read_failed_at", "created_at"],
  devices: ["vault_id", "name", "sources", "last_seen_at", "revoked_at", "created_at"],
  vaults: ["id", "account_id"],
  accounts: ["id", "email"],
};

/** Hex only, so it can sit in a connection URL without escaping. */
const PASSWORD = /^[0-9a-f]{32,128}$/;
const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;

/** Large-object functions that create or write, revoked from `PUBLIC`; absent ones are skipped. */
const LARGE_OBJECT_WRITERS = [
  "lo_create(oid)",
  "lo_creat(integer)",
  "lo_from_bytea(oid,bytea)",
  "lo_put(oid,bigint,bytea)",
  "lo_open(oid,integer)",
  "lowrite(integer,bytea)",
  "lo_truncate(integer,integer)",
  "lo_truncate64(integer,bigint)",
  "lo_unlink(oid)",
  "lo_import(text)",
  "lo_import(text,oid)",
];

const SCRAM_ITERATIONS = 4096;

/**
 * The `SCRAM-SHA-256$<iterations>:<salt>$<StoredKey>:<ServerKey>` verifier Postgres stores
 * (RFC 5802/7677), so `ALTER ROLE … PASSWORD` carries this and not the password: Postgres keeps a
 * string already in this form as given.
 */
export function scramVerifier(password: string, salt: Buffer = randomBytes(16)): string {
  const salted = pbkdf2Sync(password, salt, SCRAM_ITERATIONS, 32, "sha256");
  const clientKey = createHmac("sha256", salted).update("Client Key").digest();
  const storedKey = createHash("sha256").update(clientKey).digest();
  const serverKey = createHmac("sha256", salted).update("Server Key").digest();
  const b64 = (bytes: Buffer): string => bytes.toString("base64");
  return `SCRAM-SHA-256$${SCRAM_ITERATIONS}:${b64(salt)}$${b64(storedKey)}:${b64(serverKey)}`;
}

/** The one method this needs of a `pg` client. */
export interface Queryable {
  query(text: string): Promise<{ rows: unknown[] }>;
}

export function assistantRoleStatements(options: { readonly schema: string; readonly password: string }): string[] {
  if (!PASSWORD.test(options.password)) {
    throw new Error("ASSISTANT_DB_PASSWORD must be 32–128 lowercase hex characters (openssl rand -hex 32)");
  }
  if (!IDENTIFIER.test(options.schema)) throw new Error(`not a plain schema name: ${JSON.stringify(options.schema)}`);
  const role = ASSISTANT_DB_ROLE;
  const schema = options.schema;
  return [
    `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN CREATE ROLE ${role}; END IF; END $$`,
    `ALTER ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT ` +
      `CONNECTION LIMIT ${ASSISTANT_DB_CONNECTION_LIMIT} PASSWORD '${scramVerifier(options.password)}'`,
    `DO $$ BEGIN EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC', current_database()); END $$`,
    `DO $$ DECLARE f text; BEGIN FOREACH f IN ARRAY ARRAY['${LARGE_OBJECT_WRITERS.join("','")}'] LOOP ` +
      `IF to_regprocedure(f) IS NOT NULL THEN ` +
      `EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', to_regprocedure(f)); END IF; END LOOP; END $$`,
    // Table-level REVOKE also clears column grants, so a column dropped from the list above loses its
    // grant on the next deploy rather than lingering.
    `REVOKE ALL ON ALL TABLES IN SCHEMA ${schema} FROM ${role}`,
    `REVOKE ALL ON ALL SEQUENCES IN SCHEMA ${schema} FROM ${role}`,
    `REVOKE CREATE ON SCHEMA ${schema} FROM ${role}`,
    `GRANT USAGE ON SCHEMA ${schema} TO ${role}`,
    ...Object.entries(ASSISTANT_DB_COLUMNS).map(
      ([table, columns]) => `GRANT SELECT (${columns.join(", ")}) ON ${schema}.${table} TO ${role}`,
    ),
  ];
}

/**
 * What the role can do beyond its column grants, as one row per finding — table-level privileges and
 * sequence use in the schema (directly or through `PUBLIC`), `CREATE` or `TEMPORARY` on the database,
 * `CREATE` on the schema, anything it owns, default privileges set by or for it. Must come back empty.
 */
function effectivePrivilegesQuery(schema: string): string {
  const role = `'${ASSISTANT_DB_ROLE}'`;
  return `
    SELECT 'table privilege on ' || c.oid::regclass AS finding FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = '${schema}'
        AND has_table_privilege(${role}, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    UNION ALL SELECT 'sequence privilege on ' || c.oid::regclass FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      -- CASE, not AND: the planner may call has_sequence_privilege on a row the relkind test rejects.
      WHERE n.nspname = '${schema}'
        AND CASE WHEN c.relkind = 'S' THEN has_sequence_privilege(${role}, c.oid, 'USAGE,SELECT,UPDATE') END
    UNION ALL SELECT 'CREATE or TEMPORARY on the database'
      WHERE has_database_privilege(${role}, current_database(), 'CREATE,TEMPORARY')
    UNION ALL SELECT 'CREATE on schema ${schema}' WHERE has_schema_privilege(${role}, '${schema}', 'CREATE')
    UNION ALL SELECT 'owns ' || c.oid::regclass FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner WHERE r.rolname = ${role}
    UNION ALL SELECT 'owns schema ' || n.nspname FROM pg_namespace n JOIN pg_roles r ON r.oid = n.nspowner WHERE r.rolname = ${role}
    UNION ALL SELECT 'owns ' || p.oid::regprocedure FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner WHERE r.rolname = ${role}
    UNION ALL SELECT 'default privileges' FROM pg_default_acl d, pg_roles r WHERE r.rolname = ${role}
      AND (d.defaclrole = r.oid OR EXISTS (SELECT 1 FROM aclexplode(d.defaclacl) a WHERE a.grantee = r.oid))`;
}

/**
 * Applies the statements in one transaction, then checks what a statement cannot express before it
 * commits: that the role belongs to no other role, so nothing reaches it through membership, and that
 * its effective privileges — `PUBLIC`'s included — are its column grants and nothing more. Any
 * finding rolls the whole of it back and fails the deploy.
 */
export async function provisionAssistantRole(
  client: Queryable,
  options: { readonly schema: string; readonly password: string },
): Promise<void> {
  const statements = assistantRoleStatements(options);
  await client.query("BEGIN");
  try {
    for (const statement of statements) await client.query(statement);
    const { rows } = await client.query(
      `SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member WHERE r.rolname = '${ASSISTANT_DB_ROLE}'`,
    );
    if (rows.length > 0) throw new Error(`${ASSISTANT_DB_ROLE} is a member of another role; revoke it by hand`);
    const findings = (await client.query(effectivePrivilegesQuery(options.schema))).rows as { finding: string }[];
    if (findings.length > 0) {
      const list = findings.map((row) => row.finding).join("; ");
      throw new Error(`${ASSISTANT_DB_ROLE} holds more than its column grants: ${list}; revoke it by hand`);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}
