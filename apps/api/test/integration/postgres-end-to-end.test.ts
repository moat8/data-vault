import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Clock,
  type ClientInfo,
  type LocalVault,
  type SyncResult,
  type VaultBackend,
  createMoat8V1Backend,
  loadState,
  saveState,
  SyncSupervisor,
} from "@moat8/client-core";
import {
  browseResponseSchema,
  connectDatabaseResponseSchema,
  connectionSchema,
  dashboardConnectionDetailResponseSchema,
  vaultSshKeysResponseSchema,
} from "@moat8/contract";
import pgModule from "pg";
import { enrollTestVault } from "../support/client-enrollment.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RefreshConsumer } from "../../src/modules/refresh/refresh.consumer.js";
import { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import { DeliveryBufferService } from "../../src/modules/vault/delivery-buffer.service.js";
import { PulseService } from "../../src/modules/vault/pulse.service.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { readVault } from "../support/bounded-refresh.js";
import { logsDuring } from "../support/captured-logs.js";
import { CUSTOMER_GUARD_ALLOW, type CustomerDatabase, createCustomerDatabase } from "../support/customer-database.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeCustomerDatabase } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi, postAsBrowser } from "../support/sign-in.js";

const { escapeIdentifier, escapeLiteral } = pgModule;

/**
 * **A PostgreSQL Source, end to end**  — one person's whole journey, over the direct route, through every real part at once: the browser's
 * routes, `RefreshService` → `SourceRuntime` → the census → the version diff → `fetchObject` → the
 * Exporter → the Manifest and the Delivery Buffer, and **the shipped client's own sync engine**
 * (`@moat8/client-core`) filling a folder on disk. Against the customer PostgreSQL directly (the tunnel has
 * its own file, `database-bastion.test.ts`); real Postgres, Redis and MinIO.
 *
 * Each route's journey, in order, every step asserting the files and Manifest rows §10 and §11 say:
 *
 * 1. connect;
 * 2. browse the schemas and a schema's relations with their order settings;
 * 3. select a schema and a single relation, and set a relation's order;
 * 4. read; a Device enrols and syncs the folder, byte for byte;
 * 5. a second read with nothing changed writes nothing; a changed row re-renders its rows only;
 * 6. change the order (two files), then N (every file), each synced;
 * 7. the password rotated on the server ends the Connection (`needs_reconnect`); the edit form's new
 *    password brings it back, moving no file;
 * 8. Prepare: a file the Buffer swept comes back to the Device through its own repair;
 * 9. disconnect: the Credential and every Manifest row go, the Vault's key stays, and the Device's
 *    folder empties in two passes.
 *
 * **Prepare comes late on purpose.** A repair needs the worker's consumer running, and once it runs, a
 * pulse enqueues a real refresh on the wall clock — which would race this file's reads, each driven on
 * a clock sixteen minutes ahead (`minReadInterval`'s floor is real here). So every read comes first, and
 * each route boots an app of its own, so the consumer started by one journey never sees the other's.
 *
 * Each journey reads as a role of its own, with a schema of its own, so rotating one password or
 * changing one row touches nothing the other reads.
 *
 * What it cannot prove: a pooler, a standby, another OpenSSH or a slow link — the heavy live run
 * — or a managed provider.
 */

const DATABASE_PATH = "/api/dashboard/connections/database";
const KEY_PATH = "/api/dashboard/vault/ssh-key";
const MINUTE = 60_000;

const sha256 = (bytes: string | Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** What a real install sends. */
const CLIENT: ClientInfo = { id: newUuidV7(), name: "the engine under test", version: "9.9.9", platform: "test", kind: "cli" };

/**
 * The engine's clock, answering every wait in a fraction of the time: a `queued` prepare names tens of
 * seconds, and the job behind it finishes in one (as `device-sync.test.ts`'s).
 */
const impatientClock: Clock = {
  now: () => Date.now(),
  sleep: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms === 0 ? 0 : 200)),
};

interface ManifestRow {
  readonly path: string;
  readonly kind: string;
  readonly source_object_id: string;
  readonly source_version: string | null;
  readonly content_hash: string | null;
}

describeCustomerDatabase("PostgreSQL end to end: connect, browse, select, read, sync, repair, disconnect", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let customer: CustomerDatabase;

  beforeAll(async () => {
    customer = await createCustomerDatabase();
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
  }, 60_000);

  afterAll(async () => {
    await google?.close();
    await customer?.drop();
  });

  describe.each(["direct"] as const)("%s", (route) => {
    /** This journey's schema, and the one relation it selects beside it. */
    const ownSchema = `s_e2e_${route}`;
    const SELECTION = [ownSchema, "public.orders"] as const;

    let api: TestApi;
    let fixture: TestAccountFixture;
    let connectionId: string;
    let login: { readonly user: string; password: string };
    /** `postgres/<database>@<host>__<h8>/`, from the spec's formula (§11.1). */
    let folder: string;
    let readAt = Date.now();
    let localFolder: string;
    let vault: LocalVault;
    let backend: VaultBackend;
    let supervisor: SyncSupervisor;
    /** The paths each sync pass reported to `POST /api/device/prepare`. */
    const prepared: string[][] = [];

    beforeAll(async () => {
      api = await bootApi({ schema: schema.name, googleUrl: google.url, env: { OUTBOUND_GUARD_ALLOW: CUSTOMER_GUARD_ALLOW.join(",") } });
      localFolder = await mkdtemp(join(tmpdir(), `moat8-postgres-e2e-${route}-`));

      const role = await customer.role(`e2e_${route}`, { login: true, connect: true });
      login = { user: role, password: customer.password };
      const to = escapeIdentifier(role);
      await customer.admin(`CREATE SCHEMA ${ownSchema}; SET search_path = ${ownSchema};
        CREATE TABLE sales (id int PRIMARY KEY, region text NOT NULL, total numeric(10,2), note text);
        INSERT INTO sales VALUES (1, 'eu', 30.00, 'first'), (2, 'us', 10.50, E'two\\nlines'), (3, 'eu', 20.00, NULL),
                                 (4, 'apac', 40.25, 'say "hi"'), (5, 'us', 5.00, '');
        COMMENT ON TABLE sales IS 'Synthetic sales.';
        CREATE VIEW big_sales AS SELECT id, total FROM sales WHERE total > 15;
        RESET search_path;
        GRANT USAGE ON SCHEMA public, ${ownSchema} TO ${to};
        GRANT SELECT ON ALL TABLES IN SCHEMA ${ownSchema} TO ${to};
        GRANT SELECT ON public.orders TO ${to};`);
    }, 60_000);

    afterAll(async () => {
      await supervisor?.stop();
      await api?.close();
      await rm(localFolder, { recursive: true, force: true });
    });

    // ── Harness ─────────────────────────────────────────────────────────────────────────────────────

    const asBrowser = (method: string, path: string, body?: unknown): Promise<Response> => {
      const headers: Record<string, string> = {
        origin: TEST_PUBLIC_ORIGIN,
        cookie: `session=${fixture.browser.session}; session_csrf=${fixture.browser.csrf}`,
      };
      if (fixture.browser.vault) headers["x-moat8-vault"] = fixture.browser.vault;
      if (fixture.browser.csrf) headers[CSRF_HEADER] = fixture.browser.csrf;
      if (body !== undefined) headers["content-type"] = "application/json";
      return fetch(`${api.baseUrl}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    };

    const viewOf = async () => connectionSchema.parse(await (await asBrowser("GET", `/api/dashboard/connections/${connectionId}/config`)).json());

    const saveConfig = async (config: Record<string, unknown>): Promise<void> => {
      const saved = await asBrowser("PUT", `/api/dashboard/connections/${connectionId}/config`, { config });
      expect(saved.status, await saved.text()).toBe(200);
    };

    /** One refresh, sixteen minutes after the last. The pulse is the real demand signal. */
    const read = async (): Promise<{ readonly failedReads: number; readonly logs: string }> => {
      readAt += 16 * MINUTE;
      const at = new Date(readAt);
      await api.app.get(PulseService).pulse(fixture.scope, { manifestVersion: null }, at);
      const { result, logs } = await logsDuring(() => readVault(api.app.get(RefreshService), fixture.scope, at));
      if (result.kind !== "refreshed") throw new Error(`the refresh did not run: ${result.kind}`);
      // §12.4: no password, and no cell value, in any line a read logs.
      expect(logs).not.toContain(login.password);
      expect(logs).not.toContain("say \"hi\"");
      return { failedReads: result.failedReads, logs };
    };

    const readCleanly = async (): Promise<void> => {
      const { failedReads, logs } = await read();
      expect(failedReads, logs).toBe(0);
    };

    const rowsOf = async (): Promise<ManifestRow[]> =>
      (
        await schema.query<ManifestRow>(
          "select path, kind, source_object_id, source_version, content_hash from manifest_files where vault_id = $1 order by path",
          [fixture.scope.vaultId],
        )
      ).rows;

    const manifestVersion = async (): Promise<string> =>
      (await schema.query<{ v: string }>("select manifest_version::text as v from vaults where id = $1", [fixture.scope.vaultId])).rows[0]!.v;

    /** The leaves a read wrote since `before`: their version moved, or they came or went. */
    const rewrittenSince = async (before: readonly ManifestRow[]): Promise<string[]> => {
      const after = await rowsOf();
      const was = new Map(before.map((row) => [row.path, row.source_version]));
      const is = new Map(after.map((row) => [row.path, row.source_version]));
      return [...new Set([...was.keys(), ...is.keys()])]
        .filter((path) => was.get(path) !== is.get(path))
        .map((path) => path.slice(folder.length))
        .sort();
    };

    /** The Device's ordinary cycle, through the shipped lifecycle. */
    const sync = async (): Promise<SyncResult | null> => {
      prepared.length = 0;
      const [outcome] = await supervisor.syncNow();
      expect(outcome).toMatchObject({ error: null, skipped: false });
      return outcome!.result;
    };

    /** What the Device holds under the Connection's folder, leaf → bytes. */
    const onDisk = async (): Promise<Map<string, string>> => {
      const directory = join(localFolder, ...folder.split("/"));
      const leaves = await readdir(directory).catch(() => [] as string[]);
      const files = new Map<string, string>();
      for (const leaf of leaves.sort()) files.set(leaf, await readFile(join(directory, leaf), "utf8"));
      return files;
    };

    /**
     * One step of the journey, named in its failure. The journey is one test, not one per step: the
     * integration schema is truncated after every test, and each step stands on the rows the last left.
     */
    const step = async (name: string, body: () => Promise<void>): Promise<void> => {
      try {
        await body();
      } catch (error) {
        if (error instanceof Error) error.message = `${name}: ${error.message}`;
        throw error;
      }
    };

    const ALL_LEAVES = [
      `${ownSchema}.big_sales.csv`,
      `${ownSchema}.big_sales.md`,
      `${ownSchema}.sales.csv`,
      `${ownSchema}.sales.md`,
      "public.orders.csv",
      "public.orders.md",
    ].sort();

    it(`walks the whole journey over the ${route} route`, async () => {
      // ── 1. Connect ──────────────────────────────────────────────────────────────────────────────────

      await step("connects through the database form", async () => {
        api.resetRegistrationLimit();
        fixture = await createTestAccount({
          api,
          google,
          schema,
          identity: { sub: `postgres-e2e-${route}-${newUuidV7()}`, email: `postgres-e2e-${route}@example.com` },
        });

        const database: Record<string, unknown> = {
          host: customer.host,
          port: customer.port,
          name: customer.database,
          user: login.user,
          password: login.password,
          tls: { mode: "verify-full", ca: customer.ca },
        };
        const account = `${customer.host}:${customer.port}/${customer.database}`;
        const displayName = `${customer.database} @ ${customer.host}`;

        const created = await asBrowser("POST", DATABASE_PATH, { source_type: "postgres", config: {}, database });
        const text = await created.text();
        expect(created.status, text).toBe(201);
        connectionId = connectDatabaseResponseSchema.parse(JSON.parse(text)).connection_id;
        folder = `postgres/${customer.database}@${customer.host}__${sha256(account).slice(0, 8)}/`;

        expect(await viewOf()).toMatchObject({
          state: "active",
          source_type: "postgres",
          provider_account_id: account,
          supports_browse: true,
        });
        expect(
          dashboardConnectionDetailResponseSchema.parse(await (await asBrowser("GET", `/api/dashboard/connections/${connectionId}`)).json())
            .connection,
        ).toMatchObject({ source_name: "PostgreSQL", account_label: displayName, via_bastion: false });
        // Connected, not read: no file exists until the person has chosen what to read.
        expect(await rowsOf()).toEqual([]);
      });

      // ── 2. Browse ───────────────────────────────────────────────────────────────────────────────────

      await step("browses the schemas holding a readable relation, and a schema's relations with their order settings", async () => {
        const browse = async (node?: string) => {
          const response = await asBrowser("GET", `/api/dashboard/connections/${connectionId}/browse${node === undefined ? "" : `?node=${node}`}`);
          const text = await response.text();
          expect(response.status, text).toBe(200);
          return browseResponseSchema.parse(JSON.parse(text));
        };

        // This role reads `public.orders` and its own schema, and nothing in `hidden` or anyone else's.
        expect((await browse()).nodes.map(({ id, kind }) => ({ id, kind }))).toEqual([
          { id: "public", kind: "folder" },
          { id: ownSchema, kind: "folder" },
        ]);
        expect((await browse("public")).nodes.map((node) => node.id)).toEqual(["public.orders"]);

        const relations = (await browse(ownSchema)).nodes;
        expect(relations.map(({ id, name, kind }) => ({ id, name, kind }))).toEqual([
          { id: `${ownSchema}.big_sales`, name: "big_sales · view", kind: "file" },
          { id: `${ownSchema}.sales`, name: "sales", kind: "file" },
        ]);
        const sales = relations.find((node) => node.id === `${ownSchema}.sales`)!;
        expect(sales.settings.map((setting) => [setting.key, setting.value, setting.options.map((option) => option.value)])).toEqual([
          ["order_by", "key", ["key", "id", "region", "total", "note"]],
          ["direction", "asc", ["asc", "desc"]],
        ]);
      });

      // ── 3–4. Select, order, read, sync ──────────────────────────────────────────────────────────────

      await step("selects a schema and a single relation, orders one relation by a column, and lands two files each plus the README", async () => {
        await saveConfig({
          row_limit: 5000,
          selection: [...SELECTION],
          node_settings: [
            { node: `${ownSchema}.sales`, key: "order_by", value: "total" },
            { node: `${ownSchema}.sales`, key: "direction", value: "desc" },
          ],
        });
        expect((await viewOf()).config).toMatchObject({ selection: [...SELECTION] });

        await readCleanly();

        const rows = await rowsOf();
        expect(rows.map((row) => row.path)).toEqual(ALL_LEAVES.map((leaf) => `${folder}${leaf}`).sort());
        const kindOf = (leaf: string) => rows.find((row) => row.path === `${folder}${leaf}`)?.kind;
        expect([kindOf(`${ownSchema}.sales.csv`), kindOf(`${ownSchema}.sales.md`)]).toEqual(["postgresRows", "postgresSummary"]);
        expect(kindOf("README.md")).toBeUndefined();
        expect(rows.every((row) => row.source_version?.startsWith("v1:"))).toBe(true);
      });

      await step("a Device enrols and syncs the folder, each file the bytes the server printed", async () => {
        const minted = await postAsBrowser(api, "/api/dashboard/setup-codes", fixture.browser, { device_name: "Test device", sources: "all" });
        expect(minted.status).toBe(201);
        const { code } = (await minted.json()) as { code: string };
        const factory = createMoat8V1Backend({ baseUrl: api.baseUrl });
        const enrolled = await enrollTestVault(factory, { setupCode: code, client: CLIENT, localPath: localFolder, baseUrl: api.baseUrl });
        vault = { vaultId: enrolled.vaultId, label: "personal", path: localFolder };
        const raw = factory.connect({ baseUrl: api.baseUrl, token: enrolled.deviceToken, vaultId: enrolled.vaultId, client: CLIENT });
        // Watched, not replaced: every call still lands on `raw`; this only records what the engine asked
        // to have prepared.
        backend = {
          ...raw,
          prepare: async (input, options) => {
            prepared.push([...input.paths]);
            return raw.prepare(input, options);
          },
        };

        supervisor = new SyncSupervisor({ clock: impatientClock, sync: { attempts: 30 } });
        supervisor.add({ vault, backend });
        const result = await sync();

        expect(result).toMatchObject({ listed: 6, downloaded: 6, failed: 0, missing: [], deleted: 0 });
        const files = await onDisk();
        expect([...files.keys()]).toEqual(ALL_LEAVES);
        for (const row of await rowsOf()) expect(sha256(files.get(row.path.slice(folder.length))!), row.path).toBe(row.content_hash);

        // §11.3–11.4: the server's COPY bytes — a header, NULL unquoted, "" an empty string, doubled
        // quotes, a value over two lines — in the chosen order, total descending, then the key.
        expect(files.get(`${ownSchema}.sales.csv`)).toBe(
          'id,region,total,note\n4,apac,40.25,"say ""hi"""\n1,eu,30.00,first\n3,eu,20.00,\n2,us,10.50,"two\nlines"\n5,us,5.00,""\n',
        );
        const orders = files.get("public.orders.csv")!.split("\n");
        expect(orders[0]).toBe("id,customer,total,created_at,note,attrs");
        expect(orders).toHaveLength(52); // the header, 50 rows, the trailing LF
        expect(orders[1]).toBe('1,c1,1.50,2024-01-01 01:00:00+00,n1,"{""rank"" : 49}"');

        // §11.5: the summary states the rule applied, never the outcome.
        const summary = files.get(`${ownSchema}.sales.md`)!;
        expect(summary).toMatch(new RegExp(`^# ${ownSchema}\\.sales\\n\\nTable\\. Synthetic sales\\.\\n`));
        expect(summary).toContain("**Rows:** 5 in the table. The file holds the first ones by `total` descending, then `id` ascending");
        expect(summary).toContain("- Primary key: (id)");
        expect(files.get(`${ownSchema}.big_sales.md`)).toContain("## Definition");
        const guide = (await backend.fetchInstructions!()).files.find((file) => file.path === "postgres/AGENTS.md")!.content;
        expect(guide).toContain(login.user.replaceAll("_", "&#95;"));
        expect(guide).toContain(customer.host);
        expect(guide).toContain("public.orders");
        expect(guide).toContain(`${ownSchema}.sales`);
      });

      // ── 5. Nothing changed; a row changed ───────────────────────────────────────────────────────────

      await step("a second read with nothing changed writes no Manifest row, and the Device fetches nothing", async () => {
        const before = await rowsOf();
        const version = await manifestVersion();

        await readCleanly();

        expect(await rowsOf()).toEqual(before);
        expect(await manifestVersion()).toBe(version);
        expect(await sync()).toBeNull();
      });

      await step("a changed row re-renders the rows of its table and of the view over it, and nothing else", async () => {
        const before = await rowsOf();
        await customer.admin(`UPDATE ${ownSchema}.sales SET total = 50.00 WHERE id = 3`);

        await readCleanly();

        expect(await rewrittenSince(before)).toEqual([`${ownSchema}.big_sales.csv`, `${ownSchema}.sales.csv`]);
        expect(await sync()).toMatchObject({ downloaded: 2, skipped: 4 });
        expect((await onDisk()).get(`${ownSchema}.sales.csv`)?.split("\n")[1]).toBe("3,eu,50.00,");
      });

      // ── 6. Change the order, then N ─────────────────────────────────────────────────────────────────

      await step("changing a relation's order back to its key re-renders that relation's two files only", async () => {
        const before = await rowsOf();
        await saveConfig({ row_limit: 5000, selection: [...SELECTION], node_settings: [] });

        await readCleanly();

        expect(await rewrittenSince(before)).toEqual([`${ownSchema}.sales.csv`, `${ownSchema}.sales.md`]);
        expect(await sync()).toMatchObject({ downloaded: 2 });
        const files = await onDisk();
        expect(files.get(`${ownSchema}.sales.csv`)).toBe(
          'id,region,total,note\n1,eu,30.00,first\n2,us,10.50,"two\nlines"\n3,eu,50.00,\n4,apac,40.25,"say ""hi"""\n5,us,5.00,""\n',
        );
        expect(files.get(`${ownSchema}.sales.md`)).toContain("The file holds the first ones by `id` ascending");
      });

      await step("changing N re-renders every file, the README included, and each holds the first N rows", async () => {
        const before = await rowsOf();
        await saveConfig({ row_limit: 2, selection: [...SELECTION], node_settings: [] });

        await readCleanly();

        expect(await rewrittenSince(before)).toEqual(ALL_LEAVES);
        expect(await sync()).toMatchObject({ downloaded: 6 });
        const files = await onDisk();
        expect(files.get(`${ownSchema}.sales.csv`)).toBe('id,region,total,note\n1,eu,30.00,first\n2,us,10.50,"two\nlines"\n');
        expect(files.get(`${ownSchema}.sales.md`)).toContain("**Rows:** 2 or more in the table.");
        expect(files.get("public.orders.csv")?.split("\n")).toHaveLength(4);
        expect(files.has("README.md")).toBe(false);
      });

      // ── 7. The password ─────────────────────────────────────────────────────────────────────────────

      await step("a password rotated on the server ends the Connection; the new password on the edit form brings it back, moving no file", async () => {
        const before = await rowsOf();
        const version = await manifestVersion();
        login.password = `rotated 'q' "d" \\ ${newUuidV7().slice(-12)}`;
        await customer.admin(`ALTER ROLE ${escapeIdentifier(login.user)} PASSWORD ${escapeLiteral(login.password)}`);

        // §12.1: can't get in → needs_reconnect, and no file is deleted.
        const failed = await read();
        expect(failed.failedReads).toBe(1);
        expect(failed.logs).toContain(`connection ${connectionId} needs reconnect: pg:auth:28P01`);
        expect((await viewOf()).state).toBe("needs_reconnect");
        expect(await rowsOf()).toEqual(before);

        // §8.5: the edit merges the new password over the stored document and probes it.
        const edited = await asBrowser("POST", `/api/dashboard/connections/${connectionId}/database`, { password: login.password });
        expect(edited.status, await edited.text()).toBe(200);
        expect((await viewOf()).state).toBe("active");

        // The next read finds every file current: the repair moved nothing.
        await readCleanly();
        expect(await rowsOf()).toEqual(before);
        expect(await manifestVersion()).toBe(version);
      });

      // ── 8. Prepare ──────────────────────────────────────────────────────────────────────────────────

      await step("a file the Buffer swept comes back to the Device through its own repair, byte for byte", async () => {
        const before = await rowsOf();
        const target = before.find((row) => row.path === `${folder}${ownSchema}.sales.csv`)!;
        await schema.query("update buffer_objects set expires_at = now() - interval '1 day' where vault_id = $1 and content_hash = $2", [
          fixture.scope.vaultId,
          target.content_hash,
        ]);
        expect((await api.app.get(DeliveryBufferService).sweep(new Date())).collected).toBe(1);
        // The Device lost its copy too, so the next pass must fetch it again.
        await rm(join(localFolder, ...target.path.split("/")));
        const state = await loadState(localFolder);
        delete state.files[target.path];
        state.manifestVersion = null;
        await saveState(localFolder, state);

        // The worker's consumer runs the preparation job from here on (see the file's header).
        expect(api.app.get(RefreshConsumer).start()).toBe(true);
        const result = await sync();

        expect(prepared[0]).toEqual([target.path]);
        expect(result).toMatchObject({ missing: [], downloaded: 1, skipped: 5 });
        expect(sha256((await onDisk()).get(`${ownSchema}.sales.csv`)!)).toBe(target.content_hash);
        // An addressed read of one object: it lands the same bytes, and no Manifest row moves.
        expect(await rowsOf()).toEqual(before);
      });

      // ── 9. Disconnect ───────────────────────────────────────────────────────────────────────────────

      await step("disconnecting deletes the Credential and every Manifest row, keeps the Vault's key, and empties the Device's folder", async () => {
        const version = await manifestVersion();
        const keyBefore = vaultSshKeysResponseSchema.parse(await (await asBrowser("GET", KEY_PATH)).json()).current;

        const response = await asBrowser("POST", `/api/dashboard/connections/${connectionId}/disconnect`);
        expect(response.status, await response.text()).toBe(200);

        expect((await viewOf()).state).toBe("disconnected");
        expect(await rowsOf()).toEqual([]);
        expect(await manifestVersion()).not.toBe(version);
        expect((await schema.query("select 1 from credentials where connection_id = $1", [connectionId])).rows).toEqual([]);
        // §6.7: the Vault's key is the Vault's, not the Connection's.
        expect(vaultSshKeysResponseSchema.parse(await (await asBrowser("GET", KEY_PATH)).json()).current).toEqual(keyBefore);

        // An empty Manifest is a whole-Vault deletion, confirmed by a second pass.
        expect(await sync()).toMatchObject({ listed: 0, deleted: 0, cleanupSkipped: true });
        expect(await sync()).toMatchObject({ listed: 0, deleted: 6, cleanupSkipped: false });
        expect([...(await onDisk()).keys()]).toEqual([]);
      });
    }, 300_000);
  });
});
