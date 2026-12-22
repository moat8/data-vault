import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { InvalidConnectionTransition } from "../../src/modules/connections/connection-state.js";
import {
  ConnectionLifecycleService,
  NoSuchConnection,
  ProviderAccountAlreadyConnected,
  ProviderAccountMismatch,
  isProviderAccountCollision,
} from "../../src/modules/connections/connection-lifecycle.service.js";
import { ConnectionsRepository } from "../../src/modules/connections/connections.repository.js";
import { PROVIDER_ACCOUNT_UNIQUE_INDEX_NAMES } from "../../src/modules/connections/connections.table.js";
import { CREDENTIAL_CIPHER, type CredentialCipher } from "../../src/modules/connections/credential-cipher.js";
import { CredentialStore } from "../../src/modules/connections/credential-store.js";
import { revealSourceSecret } from "../../src/modules/connections/source-credential.js";
import type { CensusEntry } from "../../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import { ManifestFilesRepository } from "../../src/modules/vault/manifest-files.repository.js";
import { ManifestVersionRepository } from "../../src/modules/vault/manifest-version.repository.js";
import { PulseService } from "../../src/modules/vault/pulse.service.js";
import { ReconciliationService } from "../../src/modules/vault/reconciliation.service.js";
import { DatabaseService } from "../../src/platform/db/database.module.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import type { VaultScope } from "../../src/platform/db/scope/vault-scope.js";
import { createTestAccount } from "../support/account-fixture.js";
import { readVault } from "../support/bounded-refresh.js";
import { reconcileLive } from "../support/connection-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { aCompletedFullEnumeration, aCompletedPartialEnumeration, anObject } from "../support/enumeration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { aCensusPlugin } from "../support/source-plugin.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **The Connection lifecycle, against real Postgres**.
 *
 * The four acceptance criteria of this layer, each as a behaviour rather than a claim:
 *
 * 1. The four states exist and only the declared transitions happen.
 * 2. **Reconnect moves no Manifest row** — asserted on row ids and `updated_at`, because "moves no
 *    file" is a statement about rows and not about intent.
 * 3. A different provider account is **refused**, not accommodated.
 * 4. `disconnected` hard-deletes the Connection's Manifest rows and **that delete bumps
 *    `manifest_version`**.
 *
 * Everything runs through the booted module graph.
 */
describeIntegration("the Connection lifecycle", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let lifecycle: ConnectionLifecycleService;
  let credentials: CredentialStore;
  let reconciliation: ReconciliationService;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
    lifecycle = api.app.get(ConnectionLifecycleService);
    credentials = api.app.get(CredentialStore);
    reconciliation = api.app.get(ReconciliationService);
  });

  afterEach(() => api.resetRegistrationLimit());

  afterAll(async () => {
    await api?.close();
    await google?.close();
  });

  let seq = 0;
  const aVault = async (): Promise<VaultScope> => {
    seq += 1;
    const fixture = await createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `connections-${seq}-${newUuidV7()}`, email: `person-${seq}@example.com` },
    });
    return fixture.scope;
  };

  const aCredential = (token: string) => ({ kind: "apiKey" as const, secret: JSON.stringify({ accessToken: token }) });

  const connect = async (scope: VaultScope, account = "person@example.test") => {
    const connection = await lifecycle.beginConnect(scope, {
      sourceType: "fixture",
      typedName: "My fixture",
      config: { folder: "notes" },
    });
    return lifecycle.completeConnect(scope, connection.id, {
      providerAccountId: account,
      accountName: null,
      nameEntersPath: false,
      credentialOwnerId: null,
      credential: aCredential("first-token"),
    });
  };

  const positionOf = async (connectionId: string): Promise<{ cursor: string | null; cursor_reset: unknown }> => {
    const { rows } = await schema.query<{ cursor: string | null; cursor_reset: unknown }>(
      "select cursor, cursor_reset from connections where id = $1",
      [connectionId],
    );
    const row = rows[0];
    if (!row) throw new Error(`connection ${connectionId} vanished`);
    return row;
  };

  /**
   * **Is anybody waiting on a lock this backend holds?** — asked of Postgres, which is the only
   * component that knows. `pg_blocking_pids` names the *blocker*, so this is exact:
   * it cannot be satisfied by an unrelated statement in another test file's schema, and it needs no
   * timeout to be meaningful.
   */
  const isBlockedBy = async (holderPid: number): Promise<boolean> => {
    const { rows } = await schema.query<{ waiting: number }>(
      "select count(*)::int as waiting from pg_stat_activity where $1 = any(pg_blocking_pids(pid))",
      [holderPid],
    );
    return (rows[0]?.waiting ?? 0) > 0;
  };

  /**
   * The same question with the answer kept: **which** backends are waiting on this one. Two tests
   * need the waiter's own pid — a lock held across two statements is proved by asking whether
   * anybody is blocked by the backend that took it, and that backend is only identifiable as
   * *whoever is blocked by the session parking it*.
   */
  const waitersOn = async (holderPid: number): Promise<number[]> => {
    const { rows } = await schema.query<{ pid: number }>(
      "select pid from pg_stat_activity where $1 = any(pg_blocking_pids(pid))",
      [holderPid],
    );
    return rows.map((row) => row.pid);
  };

  /**
   * Waits for the database to report a fact rather than for time to pass — no sleep and no retry
   * ladder. The bound exists so a broken expectation is a red test instead of a hung file; the
   * assertion after the call is what says which fact failed to arrive.
   */
  const waitFor = async (fact: () => Promise<boolean>): Promise<void> => {
    for (let attempt = 0; attempt < 500 && !(await fact()); attempt += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  };

  const manifestRows = async (scope: VaultScope) =>
    (
      await schema.query<{ id: string; path: string; updated_at: string }>(
        "select id, path, updated_at from manifest_files where vault_id = $1 order by path",
        [scope.vaultId],
      )
    ).rows;

  describe("the four states", () => {
    it("starts a flow in connecting, with no provider account and no credential", async () => {
      const scope = await aVault();

      const connection = await lifecycle.beginConnect(scope, {
        sourceType: "fixture",
        typedName: "My fixture",
        config: { folder: "notes" },
      });

      expect(connection.state).toBe("connecting");
      expect(connection.providerAccountId).toBeNull();
      expect(connection.connectedAt).toBeNull();
      expect(await credentials.open(scope, connection.id)).toBeUndefined();
    });

    it("moves to active when a credential is attached, and records the provider account", async () => {
      const scope = await aVault();

      const active = await connect(scope);

      expect(active.state).toBe("active");
      expect(active.providerAccountId).toBe("person@example.test");
      expect(active.connectedAt).not.toBeNull();
    });

    it("moves to needs_reconnect without touching the Connection's files", async () => {
      // "In `needs_reconnect` the exported files **stay on disk** and reads of the
      // Source stop." A dead token does not end a Connection.
      const scope = await aVault();
      const connection = await connect(scope);
      await reconcileLive(
        reconciliation,
        schema,
        scope,
        aCompletedFullEnumeration(connection.id, [anObject({ sourceObjectId: "a", path: "notes/a.md" })]),
      );
      const before = await manifestRows(scope);

      const broken = await lifecycle.markNeedsReconnect(scope, connection.id, "invalid_grant", false);

      expect(broken.state).toBe("needs_reconnect");
      expect(await manifestRows(scope)).toEqual(before);
      // And the credential survives the state change; only a disconnect deletes one.
      expect(await credentials.open(scope, connection.id)).toBeDefined();
    });

    it("refuses a transition the table does not declare", async () => {
      const scope = await aVault();
      const connection = await connect(scope);
      await lifecycle.disconnect(scope, connection.id);

      // `disconnected → active` has no credential still attached to make it true.
      await expect(
        lifecycle.reconnect(scope, connection.id, {
          providerAccountId: "person@example.test",
          credentialOwnerId: null,
          accountName: null,
          nameEntersPath: false,
          credential: aCredential("t"),
        }),
      ).rejects.toThrow(InvalidConnectionTransition);
    });

    it("answers a Connection in another Vault the way it answers one that never existed", async () => {
      const mine = await aVault();
      const theirs = await aVault();
      const connection = await connect(theirs);

      await expect(lifecycle.markNeedsReconnect(mine, connection.id, "x", false)).rejects.toThrow(NoSuchConnection);
      expect(await lifecycle.find(mine, connection.id)).toBeUndefined();
    });
  });

  describe("reconnect", () => {
    it("swaps the credential and moves no Manifest row", async () => {
      // ⚠ The criterion, on rows. The prototype tombstoned a Connection's entire artifact set on
      // revocation, so a token expiring meant deleting a person's whole mailbox from their machine
      // and downloading it again.
      const scope = await aVault();
      const connection = await connect(scope);
      await reconcileLive(
        reconciliation,
        schema,
        scope,
        aCompletedFullEnumeration(connection.id, [
          anObject({ sourceObjectId: "a", path: "notes/a.md" }),
          anObject({ sourceObjectId: "b", path: "notes/b.md" }),
        ]),
      );
      const before = await manifestRows(scope);
      const versionBefore = await new ManifestVersionRepository(schema.db).current(scope);
      await lifecycle.markNeedsReconnect(scope, connection.id, "invalid_grant", false);

      const reconnected = await lifecycle.reconnect(scope, connection.id, {
        providerAccountId: "person@example.test",
        credentialOwnerId: null,
        accountName: null,
        nameEntersPath: false,
        credential: aCredential("second-token"),
      });

      expect(reconnected.id).toBe(connection.id);
      expect(reconnected.state).toBe("active");
      // Same rows, same ids, same paths, same `updated_at` — nothing moved, and nothing was even
      // rewritten with identical values.
      expect(await manifestRows(scope)).toEqual(before);
      // And no version bump, because a reconnect is not a Manifest mutation.
      expect(await new ManifestVersionRepository(schema.db).current(scope)).toBe(versionBefore);

      const opened = await credentials.open(scope, connection.id);
      expect(opened && JSON.parse(revealSourceSecret(opened))).toEqual({ accessToken: "second-token" });
    });

    it("⚠ refreshes account_label from the identity a reconnect obtains, and leaves path_name alone", async () => {
      const scope = await aVault();
      // `connect`'s `beginConnect` types "My fixture"; `completeConnect` runs with `accountName. null`,
      // so `account_label` starts life as the typed name.
      const connection = await connect(scope);
      expect(connection.accountLabel).toBe("My fixture");
      expect(connection.pathName).toBeNull();

      const renamed = await lifecycle.reconnect(scope, connection.id, {
        providerAccountId: "person@example.test",
        credentialOwnerId: null,
        credential: aCredential("second-token"),
        accountName: "Renamed At The Provider",
        nameEntersPath: false,
      });

      expect(renamed.accountLabel).toBe("Renamed At The Provider");
      // ⚠ The folder half of the row is untouched: this Source's paths read no name, so neither the
      // connect nor the reconnect has a folder to write.
      expect(renamed.pathName).toBeNull();
    });

    /** A path-carrying Connection's first half, as `connectWithToken` or the callback writes it. */
    const connectNamed = async (scope: VaultScope, accountName: string | null, account = "workspace-1") => {
      const connection = await lifecycle.beginConnect(scope, { sourceType: "fixture", typedName: null, config: {} });
      return lifecycle.completeConnect(scope, connection.id, {
        providerAccountId: account,
        accountName,
        nameEntersPath: { orElse: "Notion" },
        credentialOwnerId: null,
        credential: aCredential("first-token"),
      });
    };

    it("⚠ freezes the Source type's own name as the folder when the account names nothing, and never as the label", async () => {
      const connected = await connectNamed(await aVault(), null);

      expect(connected.pathName).toBe("Notion");
      expect(connected.accountLabel).toBeNull();
    });

    it("⚠ a reconnect heals a folder name still null, and moves no named one — not even for a new provider name", async () => {
      const scope = await aVault();
      const named = await connectNamed(scope, "Anna's space");
      const unnamed = await connectNamed(scope, "Bob's space", "workspace-2");
      await schema.query("update connections set path_name = null where id = $1", [unnamed.id]);

      const reconnectAs = (connection: { id: string; providerAccountId: string | null }, accountName: string | null) =>
        lifecycle.reconnect(scope, connection.id, {
          providerAccountId: connection.providerAccountId ?? "",
          credentialOwnerId: null,
          credential: aCredential("second-token"),
          accountName,
          nameEntersPath: { orElse: "Notion" },
        });

      // A named folder keeps every byte, whatever the provider answers now.
      const renamed = await reconnectAs(named, "Anna's renamed space");
      expect(renamed.pathName).toBe("Anna's space");
      expect(renamed.accountLabel).toBe("Anna's renamed space");
      const silent = await reconnectAs(named, null);
      expect(silent.pathName).toBe("Anna's space");

      // A null one is written, from the name the reconnect has.
      const healed = await reconnectAs(unnamed, null);
      expect(healed.pathName).toBe("Bob's space");
    });

    it("a reconnect onto a provider that names nothing keeps the previous label — silence is not news", async () => {
      const scope = await aVault();
      const connection = await connect(scope);
      expect(connection.accountLabel).toBe("My fixture");

      const reconnected = await lifecycle.reconnect(scope, connection.id, {
        providerAccountId: "person@example.test",
        credentialOwnerId: null,
        credential: aCredential("second-token"),
        // The provider answered no name this time — a repaired token probed the same way the first
        // one was — and the label a person already reads must not be blanked by that silence.
        accountName: null,
        nameEntersPath: false,
      });

      expect(reconnected.accountLabel).toBe("My fixture");
    });

    it("keeps one credential per Connection — the attachment is replaced, not accumulated", async () => {
      const scope = await aVault();
      const connection = await connect(scope);
      // ⚠ **An `active` Connection re-authorizing stays `active`**.
      // This test used to call `beginReconnect` here, on the reasoning that every trip to the
      // provider goes through `connecting`. A consent screen the user
      // closes must cost them nothing, and an expired flow must have nothing to repair.

      await lifecycle.reconnect(scope, connection.id, {
        providerAccountId: "person@example.test",
        credentialOwnerId: null,
        accountName: null,
        nameEntersPath: false,
        credential: aCredential("second-token"),
      });

      const { rows } = await schema.query<{ count: string }>(
        "select count(*)::text as count from credentials where connection_id = $1",
        [connection.id],
      );
      expect(rows[0]?.count).toBe("1");
    });

    it("starts a reconnect flow only from disconnected, so a flow never parks a working Connection", async () => {
      // *A flow moves a Connection's state only when the move is reversible without
      // inventing a transition.* The consequence this asserts is that `connecting` means exactly one
      // thing — **a Connection that has never held a credential** — which is what lets an expired
      // `state` record hard-delete a first connect and leave everything else alone.
      const scope = await aVault();
      const active = await connect(scope);

      await expect(lifecycle.beginReconnect(scope, active.id)).rejects.toThrow(InvalidConnectionTransition);

      await lifecycle.markNeedsReconnect(scope, active.id, "invalid_grant", false);
      await expect(lifecycle.beginReconnect(scope, active.id)).rejects.toThrow(InvalidConnectionTransition);

      await lifecycle.disconnect(scope, active.id);
      expect((await lifecycle.beginReconnect(scope, active.id)).state).toBe("connecting");
    });

    it("swaps the credential of an active Connection without moving it", async () => {
      // The other half: a scope change re-authorizes in place. `active → active` is deliberately not
      // a transition in `connection-state.ts` — a table that admitted self-loops would stop answering
      // "which moves are legal" by reading one value — so this is a credential swap and a refreshed
      // `connected_at`, and nothing else.
      const scope = await aVault();
      const connection = await connect(scope);

      const reconnected = await lifecycle.reconnect(scope, connection.id, {
        providerAccountId: "person@example.test",
        credentialOwnerId: null,
        accountName: null,
        nameEntersPath: false,
        credential: aCredential("widened-token"),
        grantedScopes: ["a", "b"],
      });

      expect(reconnected.state).toBe("active");
      expect(reconnected.grantedScopes).toEqual(["a", "b"]);
    });

    it("clears the cursor only when a re-authorization widened the grant", async () => {
      // *Anything that widens what a Connection may see invalidates its cursor;
      // nothing that narrows it does.* A change feed announces changes, not newly-visible things.
      const scope = await aVault();
      const connection = await connect(scope);
      await lifecycle.reconnect(scope, connection.id, {
        providerAccountId: "person@example.test",
        credentialOwnerId: null,
        accountName: null,
        nameEntersPath: false,
        credential: aCredential("t"),
        grantedScopes: ["read"],
      });
      await schema.query("update connections set cursor = 'page-7' where id = $1", [connection.id]);

      const narrowed = await lifecycle.reconnect(scope, connection.id, {
        providerAccountId: "person@example.test",
        credentialOwnerId: null,
        accountName: null,
        nameEntersPath: false,
        credential: aCredential("t"),
        grantedScopes: ["read"],
      });
      expect(narrowed.cursor).toBe("page-7");
      expect(narrowed.cursorReset).toBeNull();

      const widened = await lifecycle.reconnect(scope, connection.id, {
        providerAccountId: "person@example.test",
        credentialOwnerId: null,
        accountName: null,
        nameEntersPath: false,
        credential: aCredential("t"),
        grantedScopes: ["read", "write"],
      });
      expect(widened.cursor).toBeNull();
      expect(widened.cursorReset?.reason).toContain("scope");
    });

    it("⚠ and says nothing was lost when there was no position to lose", async () => {
      // ⚠ `cursor_reset` is a **sentence shown to a person** — *"the saved position was lost on
      // 3 August"* — and `toConnectionView` returns it whatever `sync_mode_reason` says. Stamping it
      // on every widening told a Connection that had never held a cursor it had lost something: a
      // first connect, a Source that stores none, or a row a disconnect already cleared. The cursor
      // is still nulled unconditionally, because that is what makes the next read re-enumerate.
      const scope = await aVault();
      const connection = await connect(scope);
      await lifecycle.reconnect(scope, connection.id, {
        providerAccountId: "person@example.test",
        credentialOwnerId: null,
        accountName: null,
        nameEntersPath: false,
        credential: aCredential("t"),
        grantedScopes: ["read"],
      });

      const widened = await lifecycle.reconnect(scope, connection.id, {
        providerAccountId: "person@example.test",
        credentialOwnerId: null,
        accountName: null,
        nameEntersPath: false,
        credential: aCredential("t"),
        grantedScopes: ["read", "write"],
      });

      expect(widened.cursor).toBeNull();
      expect(widened.cursorReset).toBeNull();
    });

    it("and a widening leaves an earlier, true discard standing rather than restamping it", async () => {
      // The other side of the same `case`: with no position to lose, whatever `cursor_reset` already
      // said is still true — the runtime really did discard a cursor — and a widening that took
      // nothing away must not overwrite the date on which something was taken away.
      const scope = await aVault();
      const connection = await connect(scope);
      await lifecycle.reconnect(scope, connection.id, {
        providerAccountId: "person@example.test",
        credentialOwnerId: null,
        accountName: null,
        nameEntersPath: false,
        credential: aCredential("t"),
        grantedScopes: ["read"],
      });
      await new ConnectionsRepository(schema.db).recordCursorReset(scope, connection.id, {
        reason: "the stored position was not one this Source can read",
        at: new Date("2026-08-03T09:00:00.000Z"),
      });

      const widened = await lifecycle.reconnect(scope, connection.id, {
        providerAccountId: "person@example.test",
        credentialOwnerId: null,
        accountName: null,
        nameEntersPath: false,
        credential: aCredential("t"),
        grantedScopes: ["read", "write"],
      });

      expect(widened.cursorReset?.reason).toContain("not one this Source can read");
      expect(widened.cursorReset?.at).toBe("2026-08-03T09:00:00.000Z");
    });

    it("refuses a different provider account", async () => {
      // "If the user authorizes a different mailbox, that is a *new Connection*, not
      // a reconnect." Without this guard a second account's contents pour into the first account's
      // paths in the Vault.
      const scope = await aVault();
      const connection = await connect(scope, "person@example.test");

      await expect(
        lifecycle.reconnect(scope, connection.id, {
          providerAccountId: "somebody-else@example.test",
          credentialOwnerId: null,
          accountName: null,
          nameEntersPath: false,
          credential: aCredential("their-token"),
        }),
      ).rejects.toThrow(ProviderAccountMismatch);

      // And it refused *before* writing anything: the old credential is still the one attached.
      const opened = await credentials.open(scope, connection.id);
      expect(opened && JSON.parse(revealSourceSecret(opened))).toEqual({ accessToken: "first-token" });
    });

    it("lets the same provider account connect twice under different Sources", async () => {
      // One grant per Source, so the uniqueness rule is per `(vault, source, account)`
      // and connecting the same Google account for Gmail and for Drive is two Connections.
      const scope = await aVault();
      await connect(scope);
      const second = await lifecycle.beginConnect(scope, {
        sourceType: "other-fixture",
        typedName: "Another",
        config: {},
      });

      const active = await lifecycle.completeConnect(scope, second.id, {
        providerAccountId: "person@example.test",
        accountName: null,
        nameEntersPath: false,
        credentialOwnerId: null,
        credential: aCredential("t"),
      });

      expect(active.state).toBe("active");
      expect(await lifecycle.list(scope)).toHaveLength(2);
    });
  });

  /**
   * **Reclaim from the dead, refuse the living**.
   *
   * `integration/connect-path.test.ts` walks the real callback for both; these are the same rule
   * from underneath, plus the one thing no callback test can reach — the `23505` itself, which only
   * two racing flows can provoke and which the predicate guarding it must recognise for real.
   */
  describe("an account this Vault already holds", () => {
    it("takes the account back from a disconnected row, and leaves that row disconnected", async () => {
      // The dead row's files are purged and its credential deleted, so its `provider_account_id` is
      // a tombstone — and the row has no card, so refusing the new connect
      // would leave nothing on any screen that could reach the account again.
      const scope = await aVault();
      const dead = await connect(scope);
      await lifecycle.disconnect(scope, dead.id);
      const second = await lifecycle.beginConnect(scope, {
        sourceType: "fixture",
        typedName: "My fixture, again",
        config: { folder: "notes" },
      });

      const active = await lifecycle.completeConnect(scope, second.id, {
        providerAccountId: "person@example.test",
        accountName: null,
        nameEntersPath: false,
        credentialOwnerId: null,
        credential: aCredential("second-token"),
      });

      expect(active.state).toBe("active");
      expect(active.providerAccountId).toBe("person@example.test");
      // The tombstone lost a value it could not use and **kept its
      // state**, because a flow moves a Connection's state only when the move is reversible.
      const released = await lifecycle.find(scope, dead.id);
      expect(released?.state).toBe("disconnected");
      expect(released?.providerAccountId).toBeNull();
    });

    it("refuses when the holder is alive, in every state that has a card", async () => {
      // `connecting`, `active` and `needs_reconnect` are exactly the states the dashboard gives a
      // card to. Each one has a *Reconnect* button behind it, which is what makes the refusal an
      // instruction rather than a dead end.
      for (const holderState of ["connecting", "active", "needs_reconnect"] as const) {
        const scope = await aVault();
        const holder = await connect(scope);
        if (holderState === "needs_reconnect") await lifecycle.markNeedsReconnect(scope, holder.id, "test", false);
        if (holderState === "connecting") {
          // The one state a completed connect cannot be left in, so it is written directly: a row
          // mid-flow that has *already* bound its account is reachable only by a callback that
          // bound and then failed, and the point here is the holder's state, not how it got there.
          await schema.query("update connections set state = 'connecting' where id = $1", [holder.id]);
        }
        const second = await lifecycle.beginConnect(scope, {
          sourceType: "fixture",
          typedName: "The same mailbox again",
          config: { folder: "notes" },
        });

        await expect(
          lifecycle.completeConnect(scope, second.id, {
            providerAccountId: "person@example.test",
            accountName: null,
            nameEntersPath: false,
            credentialOwnerId: null,
            credential: aCredential("second-token"),
          }),
        ).rejects.toThrow(ProviderAccountAlreadyConnected);

        // Refused before anything was written: no account, no credential, no state move.
        const refused = await lifecycle.find(scope, second.id);
        expect(refused?.state, holderState).toBe("connecting");
        expect(refused?.providerAccountId, holderState).toBeNull();
        expect(await credentials.open(scope, second.id)).toBeUndefined();
      }
    });

    it("recognises the provider-account index's own 23505, and no other unique violation", async () => {
      // ⚠ **What this proves is the predicate, against an error the real driver produced** — and
      // that is all it proves. It provokes the violation by writing the bind directly, which is the
      // statement a loser's transaction executes, and holds `isProviderAccountCollision` against the
      // error Postgres and Drizzle actually produce, `cause` chain and all; a hand-written object
      // would prove only that the test agrees with the code. It does **not** run two flows, and the
      // `catch` arm the predicate exists for is not executed here — the test below is the one that
      // races, and the two are kept apart because one is about an error's *shape* and the other
      // about a *concurrent outcome*. The comment here used to claim both.
      //
      // It has already earned its keep twice: the pg fields are **not** on the thrown error, they
      // are on its `cause` under Drizzle's `DrizzleQueryError` wrapper; and this schema is a clone,
      // so the index arrives under the name Postgres regenerated for it rather than the one the
      // migration wrote [`PROVIDER_ACCOUNT_UNIQUE_INDEX_NAMES`]. Both were assumptions until this
      // ran, and both were wrong.
      const scope = await aVault();
      await connect(scope, "person@example.test");
      const loser = await lifecycle.beginConnect(scope, {
        sourceType: "fixture",
        typedName: "The loser of the race",
        config: { folder: "notes" },
      });
      const repository = new ConnectionsRepository(api.app.get(DatabaseService).db);

      const raised = await repository
        .bindProviderAccount(scope, loser.id, "person@example.test", null)
        .then(() => undefined)
        .catch((error: unknown) => error);

      expect(raised).toBeDefined();
      // The fields the predicate reads are one level down, on the wrapped driver error — asserted
      // rather than assumed, so a Drizzle upgrade that stops wrapping fails *here*, where the reason
      // is written, instead of silently in the callback.
      const driver = (raised as { cause?: { code?: unknown; constraint?: unknown } }).cause;
      expect(driver?.code).toBe("23505");
      expect(PROVIDER_ACCOUNT_UNIQUE_INDEX_NAMES).toContain(driver?.constraint);
      expect(isProviderAccountCollision(raised)).toBe(true);
      // And it is narrow: a unique violation from some other constraint this table may grow must
      // stay a defect rather than becoming *that account is already connected*.
      expect(isProviderAccountCollision({ code: "23505", constraint: "connections_pkey" })).toBe(false);
      expect(isProviderAccountCollision({ cause: { code: "23505", constraint: "credentials_pkey" } })).toBe(false);
      expect(isProviderAccountCollision(new Error("boom"))).toBe(false);
    });

    it("lets exactly one of two callbacks racing for one account win, and refuses the other", async () => {
      // ⚠ **The race itself, driven for real against the local Postgres**, because the arm above it
      // only ever proved a predicate. Two flows for the same mailbox complete at once — the second
      // tab, the double-clicked *Connect*, the retry a person makes when the first redirect is slow —
      // and `findByProviderAccount` is a plain `select` taking no lock, so both may pass it. Which
      // arm then refuses the loser is **deliberately not asserted**: it is the read when the winner
      // committed first, and the `23505` `catch` when the two updates interleave, and both are
      // correct. What must hold either way is that one wins, one is told `already_connected` rather
      // than being handed a driver error, and the Vault ends with exactly one Connection bound to
      // the account.
      const scope = await aVault();
      const first = await lifecycle.beginConnect(scope, {
        sourceType: "fixture",
        typedName: "One tab",
        config: { folder: "notes" },
      });
      const second = await lifecycle.beginConnect(scope, {
        sourceType: "fixture",
        typedName: "The other tab",
        config: { folder: "notes" },
      });
      const complete = (id: string) =>
        lifecycle.completeConnect(scope, id, {
          providerAccountId: "person@example.test",
          accountName: null,
          nameEntersPath: false,
          credentialOwnerId: null,
          credential: aCredential("a token"),
        });

      const [a, b] = await Promise.allSettled([complete(first.id), complete(second.id)]);

      const settled = [a, b];
      expect(settled.filter((one) => one.status === "fulfilled")).toHaveLength(1);
      const rejected = settled.find((one) => one.status === "rejected");
      expect(rejected?.status === "rejected" && rejected.reason).toBeInstanceOf(ProviderAccountAlreadyConnected);
      // ⚠ And the loser's row is untouched — the whole of `completeConnect` is one transaction, so a
      // refusal from either arm leaves no bound account and no attached credential behind it. That
      // is what makes the callback's ending for this flow (removing the row) safe rather than merely
      // tidy [F7].
      const bound = (await lifecycle.list(scope)).filter((row) => row.providerAccountId !== null);
      expect(bound).toHaveLength(1);
      expect(bound[0]?.state).toBe("active");
      const loser = (await lifecycle.list(scope)).find((row) => row.id !== bound[0]?.id);
      expect(loser?.state).toBe("connecting");
      expect(await credentials.open(scope, loser?.id ?? "")).toBeUndefined();
    });
  });

  /**
   * ⚠⚠ **A Connection reconnected after a disconnect fills the Vault again**.
   *
   * `connection-state.ts` has always described `disconnected → connecting → active` as *"the files
   * were deleted and will be re-exported"*, and for a **census** Source that was false. Its stored
   * cursor is a *quiescence token*  — one opaque value compared for
   * equality against the provider's current state, whose only power is to let a read **decline to
   * enumerate at all**. `disconnect` purges the Manifest and left the token, so a mailbox that had
   * not moved since made the first read after the reconnect `incremental`, the equality held, the
   * census was declined, and the Vault stayed empty: no listing, no diff, not one file,
   * `last_read_failed_at` null, and a card saying everything was fine. It repaired itself only when
   * unrelated mail arrived, which for an archive mailbox is never — and `fullEveryMs`, the 24-hour
   * backstop that had been hiding it, was deleted by the same branch that added the Source needing
   * it.
   *
   * So the plugin below is the shape that fails: a census whose Extractor performs the quiescence
   * test the way Gmail's does. The proof is not a column — it is `manifest_files` after the second
   * read.
   */
  describe("reconnecting a Connection whose files were purged [F2]", () => {
    /** One "mailbox": what it holds, and the version the provider would report for it. */
    interface Mailbox {
      objects: string[];
      /** Gmail's `historyId`. Equal to the stored cursor ⇒ the read declines to census. */
      historyId: string;
      /**
       * ⚠⚠ **What happens to this Connection *while its read is in flight***. The
       * `census` callback is a function the test writes, so a lifecycle write performed from inside
       * it is an **exact** interleaving: no clock, no sleep, no retry — the read is genuinely
       * half-way through when the person presses *Disconnect*. It runs once and clears itself, so a
       * later read of the same Connection is ordinary.
       */
      duringCensus?: () => Promise<void>;
    }

    const mailboxes = new Map<string, Mailbox>();
    /** How many times this Connection actually enumerated. A decline does not count, which is the point. */
    const censuses = new Map<string, number>();
    let refresh: RefreshService;
    let pulses: PulseService;

    beforeAll(() => {
      refresh = api.app.get(RefreshService);
      pulses = api.app.get(PulseService);
      api.app.get(SourceRegistry).register(
        aCensusPlugin({
          extractor: {
            census: async (session, context) => {
              const mailbox = mailboxes.get(context.connectionId);
              if (!mailbox) return undefined;
              // ⚠ **The quiescence test, in the shape the Gmail Extractor writes it**: `incremental` **and** a stored cursor **and** it equals the provider's current
              // version ⇒ enumerate nothing. One call, zero writes — and, before the fix, no files.
              if (session.mode === "incremental" && session.cursor === mailbox.historyId) return undefined;
              censuses.set(context.connectionId, (censuses.get(context.connectionId) ?? 0) + 1);
              // Captured before the walk and recorded once.
              session.recordCursor(mailbox.historyId);
              const interleaved = mailbox.duringCensus;
              if (interleaved) {
                mailbox.duringCensus = undefined;
                await interleaved();
              }
              const named = [...mailbox.objects];
              return (async function* (): AsyncGenerator<CensusEntry, void> {
                for (const sourceObjectId of named) yield { sourceObjectId, kind: "note", version: "v1" };
              })();
            },
          },
        }),
      );
    });

    const T0 = new Date("2026-08-07T09:00:00.000Z");
    const after = (ms: number): Date => new Date(T0.getTime() + ms);

    /** One read, driven the way the product drives one: a pulse is the demand signal. */
    const readAt = async (scope: VaultScope, at: Date): Promise<void> => {
      await pulses.pulse(scope, { manifestVersion: null }, at);
      expect(await readVault(refresh, scope, at)).toEqual({
        kind: "refreshed",
        connections: 1,
        failedReads: 0,
        skippedByInterval: 0,
      });
    };

    const aCensusConnection = async (scope: VaultScope, account: string): Promise<string> => {
      const created = await lifecycle.beginConnect(scope, {
        sourceType: "test-source",
        typedName: "a mailbox",
        config: {},
      });
      await lifecycle.completeConnect(scope, created.id, {
        providerAccountId: account,
        accountName: null,
        nameEntersPath: false,
        credentialOwnerId: null,
        credential: aCredential("first-token"),
      });
      mailboxes.set(created.id, { objects: ["a", "b"], historyId: "h-1" });
      return created.id;
    };

    it("reads its whole corpus again, even when nothing at the provider has moved", async () => {
      const scope = await aVault();
      const connectionId = await aCensusConnection(scope, "person@example.test");

      // 1. The first read exports the corpus and stores the token.
      await readAt(scope, T0);
      expect((await manifestRows(scope)).map((row) => row.path)).toHaveLength(2);
      expect((await positionOf(connectionId)).cursor).toBe("h-1");

      // 2. The token does its job: an unchanged mailbox is not enumerated a second time. This is
      //    what makes the defect below invisible rather than merely wrong — declining is *correct*
      //    behaviour, and everything about the row says the Connection is healthy.
      await readAt(scope, after(1_000));
      expect(censuses.get(connectionId)).toBe(1);
      expect((await manifestRows(scope)).map((row) => row.path)).toHaveLength(2);

      // 3. The disconnect purges the Manifest — and must take the position with it.
      await lifecycle.disconnect(scope, connectionId);
      expect(await manifestRows(scope)).toEqual([]);
      expect(await positionOf(connectionId)).toEqual({ cursor: null, cursor_reset: null });

      // 4. Reconnect. Same row, same id, same mailbox, which has not moved: `historyId` is still
      //    `h-1`, so the stale token would still compare equal.
      await lifecycle.beginReconnect(scope, connectionId);
      await lifecycle.reconnect(scope, connectionId, {
        providerAccountId: "person@example.test",
        credentialOwnerId: null,
        accountName: null,
        nameEntersPath: false,
        credential: aCredential("second-token"),
      });

      // 5. ⚠ The property, and it is about files rather than about a column: the Vault fills again.
      //    Without the clear this read is `incremental`, the equality holds, the census is declined,
      //    and this expectation is `[]` with nothing anywhere reporting a failure.
      await readAt(scope, after(2_000));
      expect(censuses.get(connectionId)).toBe(2);
      expect((await manifestRows(scope)).map((row) => row.path)).toHaveLength(2);
      expect((await positionOf(connectionId)).cursor).toBe("h-1");
    });

    it("forgets a position a disconnect left behind, at the last moment before it could be used", async () => {
      // A Connection disconnected before that write existed. The second
      // kind this comment used to name — a row whose cursor was re-stored *after* the purge by a
      // read already in flight — is now unreachable rather than repaired, and the sequence that
      // used to produce it is driven three tests below instead of being written with raw SQL.
      // This row still is: a database state left by an older build is not a sequence anything can
      // drive, and this is the guarantee's last chance either way.
      const scope = await aVault();
      const connectionId = await aCensusConnection(scope, "person@example.test");
      await readAt(scope, T0);
      await lifecycle.disconnect(scope, connectionId);
      await schema.query("update connections set cursor = 'h-1', cursor_reset = null where id = $1", [connectionId]);

      const started = await lifecycle.beginReconnect(scope, connectionId);

      expect(started.state).toBe("connecting");
      expect(started.cursor).toBeNull();
    });

    it("gives up the cursor with the account when a tombstone's hold is released [F8]", async () => {
      // ⚠ `releaseProviderAccount` un-binds a dead row so a live Connection can take the mailbox —
      // and that row may still be reauthorized afterwards, taking the *not yet bound* branch and
      // binding **whichever** account authorizes next. A position issued for the mailbox it just
      // yielded would then be handed to a different mailbox's first read.
      const scope = await aVault();
      const dead = await aCensusConnection(scope, "person@example.test");
      await readAt(scope, T0);
      await lifecycle.disconnect(scope, dead);
      // The same two rows as above: a tombstone that kept its position through a disconnect.
      await schema.query("update connections set cursor = 'h-1' where id = $1", [dead]);

      const second = await lifecycle.beginConnect(scope, {
        sourceType: "test-source",
        typedName: "the same mailbox, again",
        config: {},
      });
      await lifecycle.completeConnect(scope, second.id, {
        providerAccountId: "person@example.test",
        accountName: null,
        nameEntersPath: false,
        credentialOwnerId: null,
        credential: aCredential("second-token"),
      });

      const released = await lifecycle.find(scope, dead);
      expect(released?.providerAccountId).toBeNull();
      expect(released?.cursor).toBeNull();
      // And still `disconnected`: releasing a hold is not a state move.
      expect(released?.state).toBe("disconnected");
    });

    /**
     * ⚠⚠ **A read that succeeds *after* its Connection has been disconnected**.
     *
     * The failure this closes is invisible to the person it happens to: `purgeConnection` used to be
     * a separate transaction from the reconcile, so *purge, then reconcile* left **Manifest rows for
     * a Connection with no card and no credential** — present on every Device that syncs next, and
     * removable by nothing, because the two deletion paths are the reconciler (which will never run
     * again for that Connection) and the purge (which already ran).
     *
     * **A race is two orders, and each order is a sequence a test can drive.** The `census` callback
     * is a function this file writes, so the lifecycle write happens *inside* the read: exact,
     * repeatable, and with no clock anywhere in it. The other order — a disconnect after the read
     * committed — is the third step of *"reads its whole corpus again"* above.
     *
     * What a sequence cannot prove is that **no other interleaving exists**. That is the row lock,
     * and it is proved structurally by the last test here.
     */
    describe("a read that lands after a disconnect", () => {
      const readStateOf = async (
        connectionId: string,
      ): Promise<{ last_read_at: Date | null; last_read_failed_at: Date | null; state: string }> => {
        const { rows } = await schema.query<{
          last_read_at: Date | null;
          last_read_failed_at: Date | null;
          state: string;
        }>("select last_read_at, last_read_failed_at, state from connections where id = $1", [connectionId]);
        const row = rows[0];
        if (!row) throw new Error(`connection ${connectionId} vanished`);
        return row;
      };

      const versionOf = async (scope: VaultScope): Promise<bigint> =>
        (await new ManifestVersionRepository(schema.db).current(scope)) ?? 0n;

      it("writes no Manifest row, no cursor and no stamp when the disconnect ran first", async () => {
        const scope = await aVault();
        const connectionId = await aCensusConnection(scope, "person@example.test");
        // A first read so there is a `last_read_at` to hold still, and a version to count from.
        await readAt(scope, T0);
        const landed = await readStateOf(connectionId);
        const versionBefore = await versionOf(scope);

        // The person presses *Disconnect* while the read is half-way through its census. The read
        // then runs to completion, exactly as a real one would: the provider answered, and nothing
        // about the enumeration is wrong.
        const mailbox = mailboxes.get(connectionId);
        if (!mailbox) throw new Error("no mailbox");
        mailbox.historyId = "h-2";
        mailbox.duringCensus = async () => {
          await lifecycle.disconnect(scope, connectionId);
        };

        await readAt(scope, after(1_000));

        // ⚠ The whole commit is refused, not part of it: no rows, no position, no `last_read_at`.
        expect(await manifestRows(scope)).toEqual([]);
        expect(await positionOf(connectionId)).toEqual({ cursor: null, cursor_reset: null });
        expect((await readStateOf(connectionId)).last_read_at).toEqual(landed.last_read_at);
        // And the version moved exactly once — by the purge, and not again by a reconcile that
        // deleted rows the purge had already deleted.
        expect(await versionOf(scope)).toBe(versionBefore + 1n);
        // Not a failure, either: `failedReads` is 0 (asserted inside `readAt`) and the failure
        // column is untouched. Nothing is broken — the provider answered and the person disconnected.
        expect((await readStateOf(connectionId)).last_read_failed_at).toBeNull();
      });

      it("writes nothing when the Connection was disconnected **and reconnected** while it ran", async () => {
        // ⚠⚠ The case that decides the shape: the row is `active` again when the read
        // lands, so a state check — in the repository, in `#land`, or under the lock — passes, and
        // the old read's cursor lands on a Connection whose Manifest is empty. The next census then
        // finds its quiescence token equal, **declines to enumerate**, and reports nothing wrong.
        // That is the *silently stops syncing* class this map exists to prevent. The window is not
        // exotic: a census is ~80 seconds of declared budget and a consent screen is ~30.
        const scope = await aVault();
        const connectionId = await aCensusConnection(scope, "person@example.test");
        await readAt(scope, T0);

        const mailbox = mailboxes.get(connectionId);
        if (!mailbox) throw new Error("no mailbox");
        mailbox.historyId = "h-2";
        mailbox.duringCensus = async () => {
          await lifecycle.disconnect(scope, connectionId);
          await lifecycle.beginReconnect(scope, connectionId);
          await lifecycle.reconnect(scope, connectionId, {
            providerAccountId: "person@example.test",
            credentialOwnerId: null,
            accountName: null,
            nameEntersPath: false,
            credential: aCredential("second-token"),
          });
        };

        await readAt(scope, after(1_000));

        // The row is `active` and has a card again — and holds nothing the old episode's read wrote.
        expect((await readStateOf(connectionId)).state).toBe("active");
        expect(await manifestRows(scope)).toEqual([]);
        expect((await positionOf(connectionId)).cursor).toBeNull();

        // ⚠ The property, and it is about files: the next read censuses and the Vault fills. With a
        // cursor left on the row by the old read this expectation is `[]`, with nothing failing.
        await readAt(scope, after(2_000));
        expect((await manifestRows(scope)).map((row) => row.path)).toHaveLength(2);
        expect((await positionOf(connectionId)).cursor).toBe("h-2");
      });

      it("cannot interleave at all: the disconnect's lock holds a landing read outside it", async () => {
        // ⚠⚠ **What a sequence test cannot reach**. The two tests above prove
        // two orders; this one proves there is no third. It opens a **real second connection**,
        // takes the row lock the disconnect takes first, and asserts a concurrent reconcile has not
        // completed while it is held — asked of Postgres itself (`pg_blocking_pids`) rather than of
        // a clock, so there is no sleep and no retry ladder anywhere in it. Remove either
        // `for update` and this fails loudly instead of going quiet.
        const scope = await aVault();
        const connectionId = await aCensusConnection(scope, "person@example.test");
        await readAt(scope, T0);
        const database = api.app.get(DatabaseService);

        let release = (): void => {};
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        let holderPid = 0;
        let locked = (): void => {};
        const hasLock = new Promise<void>((resolve) => {
          locked = resolve;
        });
        const holding = database.db.transaction(async (tx) => {
          const backend = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
          holderPid = backend.rows[0]?.pid ?? 0;
          await new ConnectionsRepository(tx).lockById(scope, connectionId);
          locked();
          await held;
        });
        await hasLock;

        let landed = false;
        const landing = reconcileLive(
          reconciliation,
          schema,
          scope,
          aCompletedFullEnumeration(connectionId, [anObject({ sourceObjectId: "a", path: "notes/a.md" })]),
        ).then((outcome) => {
          landed = true;
          return outcome;
        });

        // Wait for the database to report the block rather than for time to pass. It arrives, or
        // the loop ends and the assertion below says what happened instead.
        try {
          for (let attempt = 0; attempt < 500 && !(await isBlockedBy(holderPid)); attempt += 1) {
            await new Promise((resolve) => setImmediate(resolve));
          }
          expect(await isBlockedBy(holderPid)).toBe(true);
          expect(landed).toBe(false);
        } finally {
          // Always, so a failure here is one red test rather than a held lock every later test in
          // this file waits behind.
          release();
          await holding;
        }

        expect((await landing).reconciled).toBe(true);
      });
    });
  });

  describe("disconnect", () => {
    it("hard-deletes the Connection's Manifest rows and bumps the version", async () => {
      // Unconditional — the prototype's
      // `deleteExportedData !== false` opt-out does not survive, so there is no flag to pass.
      const scope = await aVault();
      const connection = await connect(scope);
      await reconcileLive(
        reconciliation,
        schema,
        scope,
        aCompletedFullEnumeration(connection.id, [
          anObject({ sourceObjectId: "a", path: "notes/a.md" }),
          anObject({ sourceObjectId: "b", path: "notes/b.md" }),
        ]),
      );
      const before = (await new ManifestVersionRepository(schema.db).current(scope)) ?? 0n;

      const outcome = await lifecycle.disconnect(scope, connection.id);

      expect(outcome.connection.state).toBe("disconnected");
      expect(outcome.connection.connectedAt).toBeNull();
      expect(outcome.deletedFiles).toBe(2);
      expect(outcome.manifestVersion).toBe(before + 1n);
      expect(await manifestRows(scope)).toEqual([]);
    });

    it("removes an experimental Connection's files too — the one way they ever leave", async () => {
      // Every read of an experimental Source is `incremental`
      // coverage, so an item dropped at the provider keeps its file; disconnect still removes all.
      const scope = await aVault();
      const pending = await lifecycle.beginConnect(scope, { sourceType: "slab", typedName: "Slab", config: {} });
      const connection = await lifecycle.completeConnect(scope, pending.id, {
        providerAccountId: "01HFFUSER7Q2",
        accountName: null,
        nameEntersPath: false,
        credentialOwnerId: null,
        credential: aCredential("slab-key"),
      });
      const a = anObject({ sourceObjectId: "a", path: "slab/a.md" });
      const b = anObject({ sourceObjectId: "b", path: "slab/b.md" });
      await reconcileLive(reconciliation, schema, scope, aCompletedPartialEnumeration(connection.id, "incremental", [a, b]));
      await reconcileLive(reconciliation, schema, scope, aCompletedPartialEnumeration(connection.id, "incremental", [a]));
      expect((await manifestRows(scope)).map((row) => row.path)).toEqual(["slab/a.md", "slab/b.md"]);

      const outcome = await lifecycle.disconnect(scope, connection.id);

      expect(outcome.deletedFiles).toBe(2);
      expect(await manifestRows(scope)).toEqual([]);
    });

    it("keeps unknown-empty version zero when disconnect removes no Manifest membership or processing block", async () => {
      // No membership was removed and no complete read proved emptiness: the deletion floor holds.
      const scope = await aVault();
      const connection = await connect(scope);
      const before = (await new ManifestVersionRepository(schema.db).current(scope)) ?? 0n;

      const outcome = await lifecycle.disconnect(scope, connection.id);

      expect(outcome.deletedFiles).toBe(0);
      expect(before).toBe(0n);
      expect(outcome.manifestVersion).toBe(0n);
    });

    it("deletes only its own Connection's rows", async () => {
      const scope = await aVault();
      const kept = await connect(scope, "kept@example.test");
      const going = await lifecycle.beginConnect(scope, { sourceType: "other", typedName: "b", config: {} });
      await lifecycle.completeConnect(scope, going.id, {
        providerAccountId: "going@example.test",
        accountName: null,
        nameEntersPath: false,
        credentialOwnerId: null,
        credential: aCredential("t"),
      });
      await reconcileLive(
        reconciliation,
        schema,
        scope,
        aCompletedFullEnumeration(kept.id, [anObject({ sourceObjectId: "a", path: "kept/a.md" })]),
      );
      await reconcileLive(
        reconciliation,
        schema,
        scope,
        aCompletedFullEnumeration(going.id, [anObject({ sourceObjectId: "a", path: "gone/a.md" })]),
      );

      await lifecycle.disconnect(scope, going.id);

      expect((await manifestRows(scope)).map((row) => row.path)).toEqual(["kept/a.md"]);
    });

    it("deletes the Credential regardless", async () => {
      const scope = await aVault();
      const connection = await connect(scope);

      await lifecycle.disconnect(scope, connection.id);

      expect(await credentials.open(scope, connection.id)).toBeUndefined();
    });

    it("⚠⚠ and a renewal landing afterwards cannot put one back", async () => {
      // The same race as the reconcile's, with a different writer and a worse ending. A read that
      // meets `credentialStale` renews mid-read and persists through `CredentialStore.attach`, which
      // is an `insert … on conflict do update` — so with the row already deleted there was **no
      // conflict**, the insert succeeded, and a `disconnected` Connection was left holding a freshly
      // minted, encrypted refresh token that nothing would ever delete: no sweep touches
      // `credentials`, a second disconnect cannot run, and only a later reconnect would overwrite
      // it. Meanwhile the disconnect confirmation tells the person the opposite, which is what makes
      // this a promise rather than a bug.
      const scope = await aVault();
      const connection = await connect(scope);
      await lifecycle.disconnect(scope, connection.id);

      const attached = await credentials.attach(scope, connection.id, aCredential("renewed-after-the-disconnect"));

      expect(attached).toBe(false);
      expect(await credentials.open(scope, connection.id)).toBeUndefined();
      const { rows } = await schema.query<{ count: number }>(
        "select count(*)::int as count from credentials where connection_id = $1",
        [connection.id],
      );
      expect(rows[0]?.count).toBe(0);
    });

    it("⚠⚠ and it cannot land *between* the attach's two statements either", async () => {
      // ⚠⚠ **What the test above cannot see.** It disconnects, waits for the commit, and *then*
      // attaches — so it proves the predicate and says nothing about the interleaving the predicate
      // exists for. `attach` is two statements, a `select … for update` and an `insert … on conflict`,
      // and the lock only guards the second if it is still held when the second runs: *a lock taken
      // in autocommit is released by the next statement*. `CredentialStore.attach` used to default
      // to the **pool** — so for its only mid-read caller, the renewal, the lock died with the
      // select and a disconnect could commit in the gap, leaving a `disconnected` Connection holding
      // a live refresh token nothing would ever delete.
      //
      // The interleaving is driven rather than described. A third session holds the Connection's
      // *credentials* row, which parks the attach on its `insert` — past its locking select, before
      // its write — and then the disconnect's **first statement** is asked for the Connection's row
      // lock. It must wait. Take the transaction away and it does not: it takes the lock, and every
      // assertion about what a disconnect promises goes with it.
      const scope = await aVault();
      const connection = await connect(scope);
      const database = api.app.get(DatabaseService);

      let releaseCredentialRow = (): void => {};
      const credentialRowHeld = new Promise<void>((resolve) => {
        releaseCredentialRow = resolve;
      });
      let credentialRowLocked = (): void => {};
      const holdsCredentialRow = new Promise<void>((resolve) => {
        credentialRowLocked = resolve;
      });
      let holderPid = 0;
      const holding = database.db.transaction(async (tx) => {
        const backend = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
        holderPid = backend.rows[0]?.pid ?? 0;
        await tx.execute(sql`select 1 from credentials where connection_id = ${connection.id} for update`);
        credentialRowLocked();
        await credentialRowHeld;
      });
      await holdsCredentialRow;

      let attached: boolean | undefined;
      const attaching = credentials
        .attach(scope, connection.id, aCredential("renewed-mid-read"))
        .then((answer) => {
          attached = answer;
          return answer;
        });

      let probed = false;
      let probing: Promise<void> | undefined;
      try {
        // The attach reaches its insert and stops there — asked of Postgres, which is the only
        // component that knows, rather than of a clock.
        await waitFor(() => waitersOn(holderPid).then((pids) => pids.length > 0));
        const [attachPid] = await waitersOn(holderPid);
        expect(attachPid).toBeDefined();
        expect(attached).toBeUndefined();

        // The disconnect's first statement, on its own, so the assertion is about the lock and not
        // about the four writes behind it [`ConnectionLifecycleService.disconnect`].
        probing = database.db
          .transaction(async (tx) => {
            await new ConnectionsRepository(tx).lockById(scope, connection.id);
          })
          .then(() => {
            probed = true;
          });

        await waitFor(() => waitersOn(attachPid ?? 0).then((pids) => pids.length > 0));
        // ⚠ The property: somebody is waiting on the *attach's* backend, which is only possible if
        // that backend is still holding the lock it took one statement ago.
        expect(await waitersOn(attachPid ?? 0)).not.toEqual([]);
        expect(probed).toBe(false);
      } finally {
        // Always, so a failure here is one red test rather than a held lock every later test waits
        // behind.
        releaseCredentialRow();
        await holding;
        await attaching;
        await probing;
      }

      expect(attached).toBe(true);
    });

    it("⚠⚠ and a renewal from the *previous* episode is refused although the row is active again", async () => {
      // ⚠⚠ **The variant no state predicate can see**. `disconnect → beginReconnect →
      // reconnect` ends on an `active` row, which the attach's state list admits — so a read that
      // began under the old attachment and renews mid-read would overwrite the **new** grant's
      // credential with one minted from the old grant's refresh token, and if the reconnect widened
      // scopes, `granted_scopes` would then claim an authority the stored credential does not carry.
      // The episode is `connections.connected_at`, which is a different value after the reconnect.
      const scope = await aVault();
      const connection = await connect(scope);
      const episode = connection.connectedAt;
      await lifecycle.disconnect(scope, connection.id);
      await lifecycle.beginReconnect(scope, connection.id);
      await lifecycle.reconnect(scope, connection.id, {
        providerAccountId: "person@example.test",
        credentialOwnerId: null,
        accountName: null,
        nameEntersPath: false,
        credential: aCredential("the token the person just granted"),
      });

      const attached = await credentials.attach(scope, connection.id, {
        ...aCredential("minted from the grant the person ended"),
        episode,
      });

      expect(attached).toBe(false);
      const opened = await credentials.open(scope, connection.id);
      expect(opened && JSON.parse(revealSourceSecret(opened))).toEqual({
        accessToken: "the token the person just granted",
      });
    });

    it("and a renewal inside the live episode still lands, which is the ordinary case", async () => {
      // The guard has to be a guard and not a refusal: every renewal in production carries the
      // episode its read began under, and that one is the row's.
      const scope = await aVault();
      const connection = await connect(scope);

      const attached = await credentials.attach(scope, connection.id, {
        ...aCredential("renewed"),
        episode: connection.connectedAt,
      });

      expect(attached).toBe(true);
      const opened = await credentials.open(scope, connection.id);
      expect(opened && JSON.parse(revealSourceSecret(opened))).toEqual({ accessToken: "renewed" });
    });

    it("and the same refusal does not touch a Connection that is merely reconnecting", async () => {
      // ⚠ `connecting` is on the predicate's list and has to be: `completeConnect` and `reconnect`
      // both attach **before** they move the row to `active`, inside one transaction. A predicate of
      // *"active or needs_reconnect"* alone — which is what the reconcile's guard carries — would
      // refuse every first connect in the product.
      const scope = await aVault();
      const connection = await connect(scope);
      await lifecycle.disconnect(scope, connection.id);
      await lifecycle.beginReconnect(scope, connection.id);

      const reconnected = await lifecycle.reconnect(scope, connection.id, {
        providerAccountId: "person@example.test",
        credentialOwnerId: null,
        accountName: null,
        nameEntersPath: false,
        credential: aCredential("a token from the consent screen"),
      });

      expect(reconnected.state).toBe("active");
      expect(await credentials.open(scope, connection.id)).toBeDefined();
    });

    it("leaves the Connection row itself, so its id still means something", async () => {
      // A `disconnected` Connection is a state, not a deletion — and it must be, because the
      // foreign key from `manifest_files` is `ON DELETE NO ACTION`: deleting the row would have to
      // happen *after* the purge, and there is nothing to gain from it.
      const scope = await aVault();
      const connection = await connect(scope);

      await lifecycle.disconnect(scope, connection.id);

      expect((await lifecycle.find(scope, connection.id))?.state).toBe("disconnected");
    });
  });

  describe("the credential seam, on the real store", () => {
    it("round-trips through the database encrypted", async () => {
      const scope = await aVault();
      const connection = await connect(scope);

      const { rows } = await schema.query<{ secret_encrypted: Buffer }>(
        "select secret_encrypted from credentials where connection_id = $1",
        [connection.id],
      );
      const stored = rows[0]?.secret_encrypted;

      expect(stored).toBeDefined();
      expect(stored?.toString("utf8")).not.toContain("first-token");
      expect(stored?.[0]).toBe(0x01);

      const opened = await credentials.open(scope, connection.id);
      expect(opened && JSON.parse(revealSourceSecret(opened))).toEqual({ accessToken: "first-token" });
    });

    it("is bound through a token, so a caller never names an implementation", async () => {
      // The substitution property, on the real graph: `CredentialStore` was constructed with
      // whatever `CREDENTIAL_CIPHER` resolves to, and asking the container for the token yields the
      // interface. A KMS implementation is a different `useFactory` in `connections.module.ts`.
      const cipher = api.app.get<CredentialCipher>(CREDENTIAL_CIPHER);

      const sealed = await cipher.encrypt("hello", { connectionId: "c-1", purpose: "source-credential" });
      expect(await cipher.decrypt(sealed, { connectionId: "c-1", purpose: "source-credential" })).toBe("hello");
      await expect(cipher.decrypt(sealed, { connectionId: "c-2", purpose: "source-credential" })).rejects.toThrow();
      // The credential and the flow's PKCE
      // verifier hang off one Connection and must not be interchangeable ciphertexts.
      await expect(cipher.decrypt(sealed, { connectionId: "c-1", purpose: "pkce-verifier" })).rejects.toThrow();
    });

    it("opens no credential for a Connection in another Vault", async () => {
      const mine = await aVault();
      const theirs = await aVault();
      const connection = await connect(theirs);

      expect(await credentials.open(mine, connection.id)).toBeUndefined();
      expect(await credentials.detach(mine, connection.id)).toBe(false);
      // ...and the real owner still has it.
      expect(await credentials.open(theirs, connection.id)).toBeDefined();
    });
  });

  describe("the connection foreign key", () => {
    it("refuses a Manifest row whose Connection does not exist", async () => {
      const scope = await aVault();

      // Drizzle wraps the driver error, so the constraint name is on the cause rather than on the
      // message — asserted on the name, because "it threw" would also pass for a typo in the path.
      //
      // ⚠ **Driven through the repository, and the change of door is the finding.**
      // It used to reach the constraint through `reconcile`, which now opens by locking the
      // Connection in this scope and refuses a read whose Connection is not there — so no statement
      // of that transaction ever reaches `manifest_files`, and the 23503 became unreachable from
      // above. The constraint is still the backstop and is still asserted; the row below is the one
      // production could never write in the first place.
      const thrown = await new ManifestFilesRepository(schema.db)
        .upsertByIdentity(scope, newUuidV7(), anObject({ sourceObjectId: "a", path: "orphan/a.md" }))
        .then(
          () => undefined,
          (error: unknown) => error,
        );

      expect(thrown).toBeDefined();
      expect((thrown as { cause?: { constraint?: string; code?: string } }).cause?.constraint).toBe(
        "manifest_files_connection_id_connections_id_fk",
      );
      expect((thrown as { cause?: { code?: string } }).cause?.code).toBe("23503");
    });

    it("refuses the read before it, so the constraint is a backstop and not the guard", async () => {
      // The half above the foreign key: a read whose Connection is gone is an
      // ordinary refused outcome, not an exception — nothing written, nothing bumped, and the
      // operator is not told a Source is broken.
      const scope = await aVault();

      // The episode is any value at all: there is no row to compare it against, which is the point.
      const outcome = await reconciliation.reconcile(
        scope,
        aCompletedFullEnumeration(newUuidV7(), [anObject({ sourceObjectId: "a", path: "orphan/a.md" })]),
        new Date(),
      );

      expect(outcome).toMatchObject({
        reconciled: false,
        refusal: "connection-is-no-longer-live",
        upserted: 0,
        deleted: 0,
        versionBumped: false,
      });
    });
  });
});
