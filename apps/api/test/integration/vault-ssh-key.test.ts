import {
  type SshKeyWire,
  apiErrorCodeSchema,
  ensuredVaultSshKeysResponseSchema,
  vaultSshKeysResponseSchema,
} from "@moat8/contract";
import { utils } from "ssh2";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { CredentialDecryptionError } from "../../src/modules/connections/credential-cipher.js";
import { VaultSshKeyOpener } from "../../src/modules/connections/vault-ssh-key-opener.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import {
  TEST_CLIENT_ID,
  TEST_CLIENT_SECRET,
  type TestApi,
  bootApi,
  deleteAsBrowser,
  getAsBrowser,
  postAsBrowser,
} from "../support/sign-in.js";

/**
 * **The Vault has one SSH key**  —
 * the four routes over real HTTP, the one opener against the real table, and the cascade.
 *
 * | Route | Answers |
 * |---|---|
 * | `POST /api/dashboard/vault/ssh-key` | ensure: makes the key if absent, returns it either way |
 * | `GET /api/dashboard/vault/ssh-key` | `current` and `previous`, each `null` when absent |
 * | `POST /api/dashboard/vault/ssh-key/regenerate` | a new `current`, the old one `previous`; `409 previous_key_exists` while `previous` exists; ensure when there is no key |
 * | `DELETE /api/dashboard/vault/ssh-key/previous` | `204`, and `previous` is gone |
 *
 * Every key here is a real RSA-4096 key from the real generator; the file makes about a dozen.
 */

const BASE = "/api/dashboard/vault/ssh-key";

describeIntegration("a Vault's SSH key", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
  }, 60_000);

  afterEach(() => {
    api.resetRegistrationLimit();
  });

  afterAll(async () => {
    await api.close();
    await google.close();
  });

  const enrol = (): Promise<TestAccountFixture> => {
    api.resetRegistrationLimit();
    const nonce = newUuidV7();
    return createTestAccount({ api, google, schema, identity: { sub: nonce, email: `${nonce}@example.com` } });
  };

  const read = async (fixture: TestAccountFixture) => {
    const response = await getAsBrowser(api, BASE, fixture.browser);
    expect(response.status).toBe(200);
    return vaultSshKeysResponseSchema.parse(await response.json());
  };

  const ensure = async (fixture: TestAccountFixture) => {
    const response = await postAsBrowser(api, BASE, fixture.browser);
    expect(response.status).toBe(200);
    return ensuredVaultSshKeysResponseSchema.parse(await response.json());
  };

  const regenerate = (fixture: TestAccountFixture): Promise<Response> =>
    postAsBrowser(api, `${BASE}/regenerate`, fixture.browser);

  const retire = (fixture: TestAccountFixture): Promise<Response> =>
    deleteAsBrowser(api, `${BASE}/previous`, fixture.browser);

  const rowsOf = async (vaultId: string) =>
    (
      await schema.query<{ slot: string; fingerprint: string; private_key_encrypted: Buffer }>(
        "select slot, fingerprint, private_key_encrypted from vault_ssh_keys where vault_id = $1 order by slot",
        [vaultId],
      )
    ).rows;

  const expectKey = (key: SshKeyWire | null): SshKeyWire => {
    if (key === null) throw new Error("expected a key");
    return key;
  };

  describe("ensure", () => {
    it("answers nothing before the first ensure, and makes no key by being read", async () => {
      const fixture = await enrol();

      expect(await read(fixture)).toEqual({ current: null, previous: null });
      expect(await rowsOf(fixture.scope.vaultId)).toEqual([]);
    });

    it("makes one RSA key with our comment, and returns the same key the second time", async () => {
      const fixture = await enrol();

      const first = await ensure(fixture);
      const second = await ensure(fixture);

      expect(first.previous).toBeNull();
      expect(first.current.public_key).toMatch(/^ssh-rsa AAAA\S+ moat8-data-vault@vault\.test$/);
      expect(second).toEqual(first);
      expect(await read(fixture)).toEqual(first);
      expect((await rowsOf(fixture.scope.vaultId)).map((row) => row.slot)).toEqual(["current"]);
    });

    it("gives two calls at once one key between them", async () => {
      const fixture = await enrol();

      const [left, right] = await Promise.all([ensure(fixture), ensure(fixture)]);

      expect(left.current).toEqual(right.current);
      expect(await rowsOf(fixture.scope.vaultId)).toHaveLength(1);
    });

    it("keeps each Vault's key its own", async () => {
      const one = await enrol();
      const other = await enrol();

      const mine = await ensure(one);
      expect(await read(other)).toEqual({ current: null, previous: null });
      const theirs = await ensure(other);

      expect(theirs.current.fingerprint).not.toBe(mine.current.fingerprint);
    });
  });

  describe("regenerate and retire", () => {
    it("moves the key to previous, refuses a second regenerate, and retire takes previous away", async () => {
      const fixture = await enrol();
      const original = (await ensure(fixture)).current;

      const regenerated = await regenerate(fixture);
      expect(regenerated.status).toBe(200);
      const rotated = ensuredVaultSshKeysResponseSchema.parse(await regenerated.json());
      expect(rotated.previous).toEqual(original);
      expect(rotated.current.fingerprint).not.toBe(original.fingerprint);
      expect(await read(fixture)).toEqual(rotated);

      // Two slots, no queue: refused, and nothing moved underneath the refusal.
      const again = await regenerate(fixture);
      expect(again.status).toBe(409);
      expect(await again.json()).toMatchObject({ error: apiErrorCodeSchema.enum.previous_key_exists });
      expect(await read(fixture)).toEqual(rotated);

      const retired = await retire(fixture);
      expect(retired.status).toBe(204);
      expect(await retired.text()).toBe("");
      expect(await read(fixture)).toEqual({ current: rotated.current, previous: null });

      // Retiring what is not there is still done, and a regenerate works again once it is.
      expect((await retire(fixture)).status).toBe(204);
      expect((await regenerate(fixture)).status).toBe(200);
    });

    it("acts as ensure when the Vault has no key at all", async () => {
      const fixture = await enrol();

      const regenerated = await regenerate(fixture);
      expect(regenerated.status).toBe(200);
      const keys = ensuredVaultSshKeysResponseSchema.parse(await regenerated.json());

      expect(keys.previous).toBeNull();
      expect(await read(fixture)).toEqual(keys);
    });

    it("is not step-up gated: a two-hour-old session ensures, regenerates and retires", async () => {
      const fixture = await enrol();
      await schema.query("update sessions set authenticated_at = now() - interval '2 hours'");

      expect((await postAsBrowser(api, BASE, fixture.browser)).status).toBe(200);
      expect((await regenerate(fixture)).status).toBe(200);
      expect((await retire(fixture)).status).toBe(204);
    });
  });

  describe("the private half", () => {
    it("is stored sealed and served by no route", async () => {
      const fixture = await enrol();
      const ensured = await postAsBrowser(api, BASE, fixture.browser);
      const body = await ensured.text();
      const rotated = await (await regenerate(fixture)).text();
      const listed = await (await getAsBrowser(api, BASE, fixture.browser)).text();

      for (const answer of [body, rotated, listed]) expect(answer).not.toMatch(/PRIVATE|private/);
      for (const row of await rowsOf(fixture.scope.vaultId)) {
        expect(row.private_key_encrypted[0]).toBe(0x01);
        expect(row.private_key_encrypted.toString("latin1")).not.toContain("OPENSSH");
      }
    });

    it("opens, current first and then previous, into the keys whose public halves the panel shows", async () => {
      const fixture = await enrol();
      const opener = api.app.get(VaultSshKeyOpener);
      expect(await opener.open(fixture.scope)).toEqual([]);

      await ensure(fixture);
      const keys = ensuredVaultSshKeysResponseSchema.parse(await (await regenerate(fixture)).json());
      const opened = await opener.open(fixture.scope);

      expect(opened.map((key) => key.fingerprint)).toEqual([keys.current.fingerprint, expectKey(keys.previous).fingerprint]);
      const served = [keys.current.public_key, expectKey(keys.previous).public_key];
      opened.forEach((key, index) => {
        const parsed = utils.parseKey(key.privateKey);
        if (parsed instanceof Error) throw parsed;
        expect(parsed.isPrivateKey()).toBe(true);
        expect(parsed.getPublicSSH().toString("base64")).toBe(served[index]?.split(" ")[1]);
      });
    });

    it("does not open when its row is moved to another Vault", async () => {
      const one = await enrol();
      const other = await enrol();
      await ensure(one);
      await schema.query("update vault_ssh_keys set vault_id = $1 where vault_id = $2", [
        other.scope.vaultId,
        one.scope.vaultId,
      ]);

      await expect(api.app.get(VaultSshKeyOpener).open(other.scope)).rejects.toThrow(CredentialDecryptionError);
    });
  });

  describe("Account deletion", () => {
    it("takes the Vault's keys with it", async () => {
      const fixture = await enrol();
      await ensure(fixture);
      await regenerate(fixture);
      expect(await rowsOf(fixture.scope.vaultId)).toHaveLength(2);

      await schema.query("delete from accounts where id = $1", [fixture.accountId]);

      expect(await rowsOf(fixture.scope.vaultId)).toEqual([]);
    });
  });
});
