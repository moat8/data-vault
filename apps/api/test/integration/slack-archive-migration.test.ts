import { adoptSlackArchivePolicies } from "../../src/main.slack-archive-adopt.js";
import { prepareSlackArchive } from "../../src/modules/ingestion/sources/slack/archive-planning.js";
import { ConnectionsRepository } from "../../src/modules/connections/connections.repository.js";
import { SlackArchiveRepository } from "../../src/modules/connections/slack-archive.repository.js";
import { vaultScopeForTest } from "../../src/platform/db/scope/vault-scope.testing.js";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";

// The migration seam is explicitly agreed in slack-second-horizon spec Testing Decision 8.
describeIntegration("Additive Slack archive migration", () => {
  const schema = useIntegrationSchema();
  it("preserves populated mixed-Source rows, credentials, ownership, versions and Buffer objects", async () => {
    const account = randomUUID(), vault = randomUUID();
    await schema.query("insert into accounts (id,email) values ($1,'archive-migration@example.test')", [account]);
    await schema.query("insert into vaults (id,account_id) values ($1,$2)", [vault, account]);
    let slackId: string;
    for (const source of ["slack", "gmail"]) {
      const connection = randomUUID(), parent = randomUUID(), child = randomUUID();
      if (source === "slack") slackId = connection;
      await schema.query("insert into connections (id,vault_id,source_type,config,state,cursor,connected_at) values ($1,$2,$3,$4,'active','preserved-cursor',now())",
        [connection, vault, source, JSON.stringify({ horizonDays: 30, selection: [] })]);
      await schema.query("insert into credentials (id,connection_id,kind,secret_encrypted) values ($1,$2,'apiKey',$3)", [randomUUID(), connection, Buffer.from("sealed-existing-credential")]);
      for (const [id, kind, version] of [[parent, source === "slack" ? "slackDay" : "email_thread", "canonical"], [child, "uploaded_file", null]] as const) {
        await schema.query("insert into manifest_files (id,vault_id,connection_id,path,content_hash,size_bytes,kind,source_type,source_object_id,source_version) values ($1,$2,$3,$4,$5,4,$6,$7,$8,$9)",
          [id, vault, connection, `${source}/${id}.md`, "a".repeat(64), kind, source, id, version]);
      }
      await schema.query("insert into manifest_file_memberships (parent_file_id,child_file_id) values ($1,$2)", [parent, child]);
    }
    await schema.query("insert into buffer_objects (id,vault_id,content_hash,storage_key,size_bytes,expires_at) values ($1,$2,$3,'preserved-object',4,now()+interval '1 day')", [randomUUID(), vault, "a".repeat(64)]);
    const tables = ["connections", "credentials", "manifest_files", "buffer_objects"];
    const rows = async (table: string) => (await schema.query<Record<string, unknown>>(`select * from ${table} order by id`)).rows;
    const before = await Promise.all(tables.map(rows));
    const ownership = (await schema.query("select * from manifest_file_memberships order by parent_file_id,child_file_id")).rows;
    // Remove only this newly introduced empty metadata, reproducing the pre-migration populated schema.
    await schema.query("drop table slack_archive_channels,slack_archive_coverage,slack_archive_operations,slack_archive_states");
    await schema.query(await readFile(new URL("../../drizzle/0040_slack_archive_progress.sql", import.meta.url), "utf8"));
    expect(await Promise.all(tables.map(rows))).toEqual(before);
    expect((await schema.query("select * from manifest_file_memberships order by parent_file_id,child_file_id")).rows).toEqual(ownership);
    expect((await schema.query("select count(*)::int as n from slack_archive_states")).rows[0]!.n).toBe(0);
    expect((await schema.query("select count(*)::int as n from slack_archive_operations")).rows[0]!.n).toBe(0);
    const at = new Date("2026-10-14T12:00:00.000Z");
    expect(await adoptSlackArchivePolicies(schema.db, 365, at)).toEqual({ connections: 1, changed: 1 });
    expect(await adoptSlackArchivePolicies(schema.db, 365, at)).toEqual({ connections: 1, changed: 0 });
    const scope = vaultScopeForTest(vault);
    const live = (await new ConnectionsRepository(schema.db).findById(scope, slackId!))!;
    const oldPolicy = await prepareSlackArchive(scope, schema.db, live, 365, at);
    const archive = new SlackArchiveRepository(schema.db);
    const operation = await archive.create(scope, { connectionId: slackId!, origin: "rollout", fromDay: "2025-10-14", throughDay: "2026-09-13", archiveDays: 365, generation: oldPolicy.state.generation, config: live.config, connectedAt: live.connectedAt, at });
    expect(await adoptSlackArchivePolicies(schema.db, 120, at)).toEqual({ connections: 1, changed: 1 });
    await expect(oldPolicy.validateLanding(schema.db, live)).rejects.toThrow("policy snapshot changed");
    expect((await archive.operation(scope, slackId!, operation.id))?.lifecycle).toBe("cancelled");
    expect((await archive.state(scope, slackId!))?.lastManualAt).toBeNull();
    expect(await adoptSlackArchivePolicies(schema.db, 120, at)).toEqual({ connections: 1, changed: 0 });
    expect((await schema.query("select count(*)::int as n from slack_archive_states")).rows[0]!.n).toBe(1);
    expect((await schema.query("select count(*)::int as n from slack_archive_operations")).rows[0]!.n).toBe(1);
    expect(await Promise.all(tables.map(rows))).toEqual(before);
    expect((await schema.query("select * from manifest_file_memberships order by parent_file_id,child_file_id")).rows).toEqual(ownership);

  });
});
