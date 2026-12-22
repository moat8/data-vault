import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { MIGRATIONS_FOLDER } from "../../src/platform/db/migrate.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";

describeIntegration("Attachment backfill migrations", () => {
  const schema = useIntegrationSchema();

  it("resets only affected versions and cursors, preserving delivered data", async () => {
    const account = randomUUID(), vault = randomUUID();
    await schema.query("insert into accounts (id,email) values ($1,'converter-migration@example.test')", [account]);
    await schema.query("insert into vaults (id,account_id) values ($1,$2)", [vault, account]);
    const resetFiles = new Set<string>(), resetConnections = new Set<string>();
    for (const [index, source] of ["gmail", "slack", "google_drive", "fixture", "gmail"].entries()) {
      const connection = randomUUID(), parent = randomUUID();
      const affected = index < 3;
      if (affected && source === "gmail") resetConnections.add(connection);
      await schema.query("insert into connections (id,vault_id,source_type,config,state,cursor,force_full_next_read) values ($1,$2,$3,'{}','active','quiet',true)", [connection, vault, source]);
      const files = [parent, randomUUID(), randomUUID(), randomUUID()];
      for (const [position, id] of files.entries()) {
        const reason = position === 1 ? (index === 4 ? "converter: encrypted" : "converter: unsupported_content") : position === 2 ? "converter: encrypted" : null;
        await schema.query(`insert into manifest_files (id,vault_id,connection_id,path,content_hash,size_bytes,kind,source_type,source_object_id,source_version,unretrievable_code,unretrievable_reason)
          values ($1,$2,$3,$4,$5,4,$6,$7,$8,'settled',$9,$10)`,
        [id, vault, connection, `${source}/${id}.md`, "a".repeat(64), position === 0 ? "email_thread" : "uploaded_file", source, id, reason ? "refused_by_source" : null, reason]);
        if (position > 0) await schema.query("insert into manifest_file_memberships (parent_file_id,child_file_id) values ($1,$2)", [parent, id]);
        if (affected && position < 2) resetFiles.add(id);
      }
    }
    await schema.query("insert into buffer_objects (id,vault_id,content_hash,storage_key,size_bytes,expires_at) values ($1,$2,$3,'preserved',4,now()+interval '1 day')", [randomUUID(), vault, "a".repeat(64)]);
    const rows = async (table: string) => (await schema.query<Record<string, unknown>>(`select * from ${table} order by id`)).rows;
    const edges = async () => (await schema.query("select * from manifest_file_memberships order by parent_file_id,child_file_id")).rows;
    const before = await rows("manifest_files"), connections = await rows("connections");
    const buffer = await rows("buffer_objects"), memberships = await edges();
    const migration = readFileSync(join(MIGRATIONS_FOLDER, "0036_converter_content_type_reset.sql"), "utf8");
    await schema.query(migration);
    expect(await rows("manifest_files")).toEqual(before.map((row) => resetFiles.has(row.id as string) ? { ...row, source_version: null } : row));

    expect(await rows("connections")).toEqual(connections.map((row) => resetConnections.has(row.id as string) ? { ...row, cursor: null } : row));
    expect(await rows("buffer_objects")).toEqual(buffer);
    expect(await edges()).toEqual(memberships);
    await schema.query(migration);
    expect(await rows("manifest_files")).toEqual(before.map((row) => resetFiles.has(row.id as string) ? { ...row, source_version: null } : row));

    const beforeText = await rows("manifest_files"), connectionsBeforeText = await rows("connections");
    await schema.query(readFileSync(join(MIGRATIONS_FOLDER, "0037_text_attachment_backfill.sql"), "utf8"));
    expect(await rows("manifest_files")).toEqual(beforeText.map((row) => row.source_type === "gmail" && row.kind === "email_thread" ? { ...row, source_version: null } : row));
    expect(await rows("connections")).toEqual(connectionsBeforeText.map((row) => row.source_type === "gmail" ? { ...row, cursor: null } : row));
    expect(await rows("buffer_objects")).toEqual(buffer);
    expect(await edges()).toEqual(memberships);
  });
});
