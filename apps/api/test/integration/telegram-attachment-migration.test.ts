import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { AesGcmCredentialCipher } from "../../src/modules/connections/credential-cipher.js";
import { TelegramStoreRepository, type TelegramStoreWriter } from "../../src/modules/connections/telegram-store.repository.js";
import { HeldMessagesSweepRepository } from "../../src/modules/connections/unscoped/held-messages-sweep.repository.js";
import { familyKeyOf, migrationLink } from "../../src/modules/ingestion/sources/telegram/document.js";
import { MIGRATIONS_FOLDER } from "../../src/platform/db/migrate.js";
import { vaultScopeForTest } from "../../src/platform/db/scope/vault-scope.testing.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";

const cipher = new AesGcmCredentialCipher("synthetic-receiving-test-key-at-least-32-characters");
const chat = -123456789;
const sentAt = new Date("2026-03-04T08:00:00Z");
const ref = { fileKey: chat, topicId: null, day: "2026-03-04" };
const family = familyKeyOf("synthetic-family");
const document = (handle = "synthetic-handle", identity = "synthetic-family") => JSON.stringify({ v: 1, caption: "useful text", media: { kind: "document", file_name: "report.pdf", descriptor: { file_id: handle, file_unique_id: identity, mime_type: "application/pdf" } } });

// Real isolated PostgreSQL and the actual receiving writer; no fake database or provider.
describeIntegration("Telegram receiving attachment storage and migration", () => {
  const schema = useIntegrationSchema();
  const repository = () => new TelegramStoreRepository(schema.db, cipher);
  const seed = async () => {
    const scope = vaultScopeForTest(), connectionId = randomUUID(), account = randomUUID();
    await schema.query("insert into accounts (id,email) values ($1,$2)", [account, `${account}@example.test`]);
    await schema.query("insert into vaults (id,account_id) values ($1,$2)", [scope.vaultId, account]);
    await schema.query("insert into connections (id,vault_id,source_type,state,config,cursor) values ($1,$2,'telegram','active','{}','legacy-cursor')", [connectionId, scope.vaultId]);
    await repository().insertBot(scope, { connectionId, botId: 7000000001, botUsername: "synthetic_bot" });
    const write = <T>(run: (writer: TelegramStoreWriter, groupId: string) => Promise<T>, lock: "share" | "update" = "share") => schema.db.transaction(async (tx) => {
      const writer = await new TelegramStoreRepository(tx, cipher).openForReceiving(scope, connectionId);
      if (!writer) throw new Error("missing writer");
      const group = await writer.groupFor({ chatId: chat, chatType: "group", isForum: false, groupDocument: '{"v":1,"title":"Synthetic group","title_date":1}', initial: { admission: "collecting", reason: "gate_off" }, linkWaitUntil: null }, () => lock);
      return run(writer, group.id);
    });
    const input = (groupId: string, fields = {}) => ({ groupId, chatId: chat, messageId: 1, topicId: null, inForum: false, sentAt, day: ref.day, kind: "content" as const, document: document(), familyKey: family, held: false, ...fields });
    return { scope, connectionId, write, input, reader: repository().openForReading(scope, connectionId) };
  };

  it("updates or clears sealed descriptor and family key only for accepted writes", async () => {
    const f = await seed();
    expect(await f.write((w, g) => w.storeMessage(f.input(g)))).toBe(true);
    const row = async () => (await schema.query("select * from telegram_messages where connection_id=$1", [f.connectionId])).rows;
    const original = await row();
    expect(await f.write((w, g) => w.storeMessage(f.input(g, { document: document("duplicate", "other"), familyKey: familyKeyOf("other") })))).toBe(false);
    expect(await row()).toEqual(original);
    expect(await f.write((w, g) => w.storeEdit({ ...f.input(g, { document: document("new-handle", "other"), familyKey: familyKeyOf("other") }), editedAt: new Date("2026-03-04T10:00:00Z") }))).toBe(true);
    const accepted = await row();
    expect((accepted[0] as { family_key: string }).family_key).toBe(familyKeyOf("other"));
    for (const fields of [{ editedAt: new Date("2026-03-04T09:00:00Z") }, { editedAt: new Date("2026-03-04T10:00:00Z") }, { editedAt: new Date("2026-03-04T11:00:00Z"), held: true }]) {
      expect(await f.write((w, g) => w.storeEdit({ ...f.input(g), ...fields }))).toBe(false);
      expect(await row()).toEqual(accepted);
    }
    expect(await f.write((w, g) => w.storeEdit({ ...f.input(g, { document: '{"v":1,"text":"attachment removed"}', familyKey: null }), editedAt: new Date("2026-03-04T12:00:00Z") }))).toBe(true);
    expect((await row())[0]).toMatchObject({ family_key: null });
    expect(await f.reader.familyWitnesses(familyKeyOf("other"), 32)).toEqual([]);
    expect(await f.reader.occurrenceWitness(chat, 1)).toMatchObject({ ...ref, message: { document: '{"v":1,"text":"attachment removed"}' } });
    expect(await f.reader.occurrenceWitness(chat, 999)).toBeNull();
    expect(await repository().occurrenceMatches(f.scope, f.connectionId, { chatId: chat, messageId: 1, familyKey: null })).toBe(true);
    expect(await repository().occurrenceMatches(f.scope, f.connectionId, { chatId: chat, messageId: 1, familyKey: family })).toBe(false);
    expect(await repository().occurrenceMatches(f.scope, f.connectionId, { chatId: chat, messageId: 999, familyKey: null })).toBe(false);
    expect((await f.reader.day(ref))?.messages[0]?.document).toBe('{"v":1,"text":"attachment removed"}');
  });

  it("bounds and scopes indexed witnesses, using saved held state even after a new verdict", async () => {
    const f = await seed(), other = await seed();
    await f.write(async (w, g) => {
      for (let messageId = 1; messageId <= 40; messageId++) await w.storeMessage(f.input(g, { messageId, held: messageId === 40 }));
    });
    await other.write((w, g) => w.storeMessage(other.input(g)));
    expect(await f.reader.familyWitnesses(family, 3)).toHaveLength(3);
    expect(await f.reader.familyWitnesses(family, 32)).toHaveLength(32);
    await expect(f.reader.familyWitnesses(family, 33)).rejects.toThrow(TypeError);
    await expect(f.reader.familyWitnesses("not-a-family-key", 1)).rejects.toThrow(TypeError);
    expect(await repository().openForReading(other.scope, f.connectionId).familyWitnesses(family, 32)).toEqual([]);
    expect(await repository().openForReading(other.scope, f.connectionId).occurrenceWitness(chat, 1)).toBeNull();
    expect(await f.reader.occurrenceWitness(chat, 40)).toBeNull();
    await expect(f.reader.occurrenceWitness(chat, 0)).rejects.toThrow(TypeError);
    expect(await repository().occurrenceMatches(other.scope, f.connectionId, { chatId: chat, messageId: 1, familyKey: family })).toBe(false);
    expect(await repository().occurrenceMatches(f.scope, f.connectionId, { chatId: chat, messageId: 40, familyKey: family })).toBe(false);
    await f.write(async (w, g) => w.recordGate(g, { admission: { admission: "pending", reason: "check_failed", at: new Date() } }, { releaseHeld: false }), "update");
    expect(await f.reader.familyWitnesses(family, 32)).toHaveLength(32);
    await f.write(async (w, g) => w.recordGate(g, { admission: { admission: "collecting", reason: "gate_off", at: new Date() } }, { releaseHeld: true }), "update");
    const released = (await schema.query<{ held: boolean; family_key: string }>("select held,family_key from telegram_messages where connection_id=$1 and message_id=40", [f.connectionId])).rows[0];
    expect(released).toEqual({ held: false, family_key: family });
    await schema.query(`insert into telegram_messages (id,connection_id,group_id,chat_id,message_id,sent_at,day,kind,document_encrypted,family_key)
      select gen_random_uuid(),connection_id,group_id,chat_id,n,sent_at,day,kind,decode('ff','hex'),$2
      from telegram_messages cross join generate_series(10000,15000) n where connection_id=$1 and message_id=1`, [f.connectionId, familyKeyOf("unrelated-family")]);
    await schema.query("analyze telegram_messages");
    const plan = await schema.db.transaction(async (tx) => {
      return tx.execute(sql`explain (format json) select chat_id,message_id from telegram_messages where connection_id=${f.connectionId} and family_key=${family} and not held and family_key is not null order by chat_id,message_id limit 3`);
    });
    expect(JSON.stringify(plan.rows)).toContain("connection_id_family_key");
    expect(JSON.stringify(plan.rows)).toContain("Index Cond");
    expect(JSON.stringify(plan.rows)).toContain('"Node Type":"Limit"');
    await schema.db.transaction(async (tx) => {
      const gate = await new TelegramStoreRepository(tx, cipher).openForGate(f.scope, f.connectionId, "share");
      const group = (await schema.query<{ id: string }>("select id from telegram_groups where connection_id=$1", [f.connectionId])).rows[0]!;
      await gate!.recordBotLeft(group.id, new Date());
    });
    expect(await f.reader.familyWitnesses(family, 32)).toHaveLength(32);
    await repository().purge(f.scope, f.connectionId);
    expect(await f.reader.familyWitnesses(family, 32)).toEqual([]);
  });

  it("refusal deletes held descriptors without hiding already unheld history", async () => {
    const f = await seed();
    expect(await repository().setGate(f.scope, f.connectionId, true)).toBe(true);
    await f.write(async (w, g) => {
      await w.storeMessage(f.input(g));
      await w.storeMessage(f.input(g, { messageId: 2, held: true }));
    });
    const loaded = (await f.reader.gatePass()).groups[0]!;
    expect(await f.reader.settleGate(loaded.groupId, loaded, { gateOn: true, pairedAt: null }, {
      attemptAt: null, write: { admission: { admission: "refused", reason: "paired_account_not_member", at: new Date() } },
      held: "delete", revise: () => null,
    })).toBe(true);
    expect((await schema.query("select message_id,family_key from telegram_messages")).rows).toEqual([{ message_id: 1, family_key: family }]);
    expect(await f.reader.familyWitnesses(family, 32)).toHaveLength(1);
  });

  it("expires held descriptors and keeps family placement through a migration fold", async () => {
    const f = await seed();
    await f.write(async (w, g) => {
      await w.storeMessage(f.input(g));
      await w.storeMessage(f.input(g, { messageId: 2, held: true }));
    });
    await schema.query("update telegram_messages set created_at='2026-01-01' where held");
    const sweep = new HeldMessagesSweepRepository(schema.db);
    const expired = await sweep.expired(new Date("2026-01-05"), 32);
    expect(expired).toHaveLength(1);
    await schema.db.transaction((tx) => new HeldMessagesSweepRepository(tx).discard(expired[0]!, new Date("2026-01-05"), new Date("2026-01-06")));
    expect((await schema.query("select family_key from telegram_messages where held")).rows).toEqual([]);
    const before = await f.reader.day(ref);
    const newChatId = -1_001_234_567_890;
    await schema.db.transaction(async (tx) => {
      const writer = await new TelegramStoreRepository(tx, cipher).openForReceiving(f.scope, f.connectionId);
      const group = await writer!.groupFor({ chatId: newChatId, chatType: "supergroup", isForum: true, groupDocument: '{"v":1,"title":"Forum","title_date":2}', initial: { admission: "collecting", reason: "gate_off" }, linkWaitUntil: new Date("2030-01-01") }, () => "update");
      await writer!.storeMessage(f.input(group.id, { chatId: newChatId, topicId: 7, inForum: true, held: true }));
    });
    await schema.db.transaction(async (tx) => {
      const gate = await new TelegramStoreRepository(tx, cipher).openForGate(f.scope, f.connectionId, "update");
      const group = (await schema.query<{ id: string }>("select id from telegram_groups where connection_id=$1 and file_key=$2", [f.connectionId, chat])).rows[0]!;
      await gate!.linkMigration(group.id, migrationLink({ oldChatId: chat, newChatId, linkedBy: "api_error", at: null }, new Date()));
    });
    expect((await f.reader.familyWitnesses(family, 32)).map((w) => [w.fileKey, w.topicId, w.message.chatId, w.message.messageId])).toEqual([[chat, 7, newChatId, 1], [chat, null, chat, 1]]);
    expect((await f.reader.day(ref))?.snapshotRevision).not.toBe(before?.snapshotRevision);
    expect(await f.reader.occurrenceWitness(newChatId, 1)).toMatchObject({ fileKey: chat, topicId: 7, day: ref.day, message: { chatId: newChatId, messageId: 1 } });
  });

  it("applies the actual migration to seeded legacy rows without changing existing content or ownership", async () => {
    const f = await seed();
    await f.write((w, g) => w.storeMessage(f.input(g, { document: '{"v":1,"text":"legacy history"}', familyKey: null })));
    const parent = randomUUID(), child = randomUUID(), hash = "a".repeat(64);
    for (const id of [parent, child]) await schema.query("insert into manifest_files (id,vault_id,connection_id,path,content_hash,size_bytes,kind,source_type,source_object_id,source_version) values ($1,$2,$3,$4,$5,4,'chat_log','telegram',$6,'legacy-version')", [id, f.scope.vaultId, f.connectionId, `${id}.md`, hash, id]);
    await schema.query("insert into manifest_file_memberships (parent_file_id,child_file_id) values ($1,$2)", [parent, child]);
    await schema.query("insert into buffer_objects (id,vault_id,content_hash,storage_key,size_bytes,expires_at) values ($1,$2,$3,'preserved',4,now()+interval '1 day')", [randomUUID(), f.scope.vaultId, hash]);
    await schema.query("alter table telegram_messages drop column family_key");
    const before = (await schema.query("select * from telegram_messages")).rows;
    const names = ["connections", "manifest_files", "manifest_file_memberships", "buffer_objects"];
    const preserved = await Promise.all(names.map(async (name) => (await schema.query(`select * from ${name}`)).rows));
    await schema.query(readFileSync(join(MIGRATIONS_FOLDER, "0050_telegram_document_family.sql"), "utf8"));
    await schema.query(readFileSync(join(MIGRATIONS_FOLDER, "0051_push_parent_lookup.sql"), "utf8"));
    expect((await schema.query("select * from telegram_messages")).rows).toEqual(before.map((row) => ({ ...row, family_key: null })));
    expect(await Promise.all(names.map(async (name) => (await schema.query(`select * from ${name}`)).rows))).toEqual(preserved);
    expect((await f.reader.day(ref))?.messages[0]?.document).toBe('{"v":1,"text":"legacy history"}');
    expect(await f.reader.familyWitnesses(family, 32)).toEqual([]);
    const index = (await schema.query<{ indexdef: string }>("select indexdef from pg_indexes where schemaname=$1 and indexname='telegram_messages_connection_id_family_key_idx'", [schema.name])).rows[0]!;
    expect(index.indexdef).toContain("connection_id, family_key, chat_id, message_id");
    expect(index.indexdef).toContain("NOT held");
    const column = (await schema.query<{ is_nullable: string }>("select is_nullable from information_schema.columns where table_schema=$1 and table_name='telegram_messages' and column_name='family_key'", [schema.name])).rows[0];
    expect(column?.is_nullable).toBe("YES");
    const manifestIndexes = (await schema.query<{ indexname: string; indexdef: string }>("select indexname,indexdef from pg_indexes where schemaname=$1 and indexname in ('manifest_files_pending_parent_idx','manifest_files_object_prefix_idx')", [schema.name])).rows;
    expect(manifestIndexes).toHaveLength(2);
    expect(manifestIndexes.find((i) => i.indexname === "manifest_files_pending_parent_idx")?.indexdef).toContain("source_version IS NULL");
    expect(manifestIndexes.find((i) => i.indexname === "manifest_files_object_prefix_idx")?.indexdef).toContain("text_pattern_ops");
  });

  it("keeps >500 tied days bounded and does not skip a low-xid commit between pinned pages", async () => {
    const f = await seed();
    await expect(f.reader.changes(undefined, { limit: 501 })).rejects.toThrow(TypeError);
    await expect(f.reader.changes(undefined, { limit: 0 })).rejects.toThrow(TypeError);
    await expect(f.reader.changes(undefined, { limit: 1, after: { ...ref, firstChange: "1" } })).rejects.toThrow(TypeError);
    await f.write(async (w, g) => {
      for (let n = 0; n < 503; n++) {
        const date = new Date(Date.UTC(2020, 0, n + 1));
        await w.storeMessage(f.input(g, { messageId: n + 1, sentAt: date, day: date.toISOString().slice(0, 10) }));
      }
    });
    let written!: () => void, release!: () => void;
    const ready = new Promise<void>((resolve) => { written = resolve; });
    const commit = new Promise<void>((resolve) => { release = resolve; });
    const low = f.write(async (w, g) => {
      await w.storeMessage(f.input(g, { messageId: 9001 }));
      written();
      await commit;
    });
    await ready;
    try {
      const first = await f.reader.changes(undefined, { limit: 500 });
      expect(first.days).toHaveLength(500);
      expect(first.next).toBeDefined();
      await f.write((w, g) => w.storeMessage(f.input(g, { messageId: 9002 })));
      const before = await f.reader.day(ref);
      const maxBefore = (await schema.query<{ xid: string }>("select max(changed_xid)::text as xid from telegram_messages where day=$1", [ref.day])).rows[0]!.xid;
      release();
      await low;
      const after = await f.reader.day(ref);
      expect(after?.snapshotRevision).not.toBe(before?.snapshotRevision);
      expect((await schema.query<{ xid: string }>("select max(changed_xid)::text as xid from telegram_messages where day=$1", [ref.day])).rows[0]!.xid).toBe(maxBefore);
      expect(await repository().daySnapshotRevision(f.scope, f.connectionId, ref)).toBe(after?.snapshotRevision);
      const second = await f.reader.changes(undefined, { limit: 500, horizon: first.horizon, scanCeiling: first.scanCeiling!, after: first.next! });
      expect(second.horizon).toBe(first.horizon);
      // Other cluster commits may put the late row below xmax; the original 503-day tie must still drain.
      expect(second.days.filter((day) => day.day !== ref.day)).toHaveLength(3);
      expect(new Set([...first.days, ...second.days].filter((day) => day.day !== ref.day).map((day) => day.day)).size).toBe(503);
      expect(second.days.length).toBeLessThanOrEqual(4);
      expect(second.scanCeiling).toBe(first.scanCeiling);
      expect(second.next).toBeUndefined();
      const next = await f.reader.changes(first.horizon, { limit: 500 });
      const replay = [...next.days];
      if (next.next) {
        const tail = await f.reader.changes(first.horizon, { limit: 500, horizon: next.horizon, scanCeiling: next.scanCeiling!, after: next.next });
        expect(tail.next).toBeUndefined(); replay.push(...tail.days);
      }
      // An older transaction in another isolated schema may make all 503 original days replay too.
      expect(replay).toContainEqual(expect.objectContaining(ref));
      expect(after?.messages.map((m) => m.messageId)).toEqual([9001, 9002]);
    } finally { release(); await low; }
  });

  it("renders visible higher-xid days before a held lower-xid commit and replays a commit behind the page key", async () => {
    const f = await seed();
    await f.write((w, g) => w.storeMessage(f.input(g)));
    let written!: () => void, release!: () => void;
    const ready = new Promise<void>((resolve) => { written = resolve; });
    const commit = new Promise<void>((resolve) => { release = resolve; });
    const low = f.write(async (w, g) => {
      await w.storeMessage(f.input(g, { messageId: 9001, day: "2025-01-01", sentAt: new Date("2025-01-01T08:00:00Z") }));
      written(); await commit;
    });
    await ready;
    try {
      await f.write(async (w, g) => {
        await w.storeMessage(f.input(g, { messageId: 9002, day: "2027-01-01", sentAt: new Date("2027-01-01T08:00:00Z") }));
        await w.storeMessage(f.input(g, { messageId: 9003, day: "2028-01-01", sentAt: new Date("2028-01-01T08:00:00Z") }));
      });
      const first = await f.reader.changes(undefined, { limit: 2 });
      expect(first.days.map((day) => day.day)).toContain("2027-01-01");
      expect(BigInt(first.scanCeiling!)).toBeGreaterThan(BigInt(first.horizon));
      expect(first.next).toBeDefined();
      release(); await low;
      const second = await f.reader.changes(undefined, { limit: 2, horizon: first.horizon, scanCeiling: first.scanCeiling!, after: first.next! });
      expect(second.days.map((day) => day.day)).toEqual(["2028-01-01"]);
      expect(second.next).toBeUndefined();
      expect(second.horizon).toBe(first.horizon);
      const replay = await f.reader.changes(first.horizon, { limit: 10 });
      expect(replay.days.map((day) => day.day)).toContain("2025-01-01");
    } finally { release(); await low; }
  });

  it("serializes receiving behind snapshot validation through the existing Connection lock", async () => {
    const f = await seed();
    await f.write((w, g) => w.storeMessage(f.input(g)));
    const snapshot = (await f.reader.day(ref))!.snapshotRevision;
    await schema.db.transaction(async (tx) => {
      await tx.execute(sql`select id from connections where id=${f.connectionId} for update`);
      expect(await new TelegramStoreRepository(tx, cipher).daySnapshotRevision(f.scope, f.connectionId, ref)).toBe(snapshot);
      await expect(schema.db.transaction(async (writerTx) => {
        await writerTx.execute(sql`set local lock_timeout = '100ms'`);
        await new TelegramStoreRepository(writerTx, cipher).openForReceiving(f.scope, f.connectionId);
      })).rejects.toThrow();
      expect(await new TelegramStoreRepository(tx, cipher).daySnapshotRevision(f.scope, f.connectionId, ref)).toBe(snapshot);
    });
    await f.write((w, g) => w.storeEdit({ ...f.input(g, { document: document("rotated-handle") }), editedAt: new Date("2026-03-04T10:00:00Z") }));
    expect((await f.reader.day(ref))?.snapshotRevision).not.toBe(snapshot);
  });
});
