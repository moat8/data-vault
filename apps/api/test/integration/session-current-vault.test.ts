import { sessionVaultOf } from "../support/sign-in.js";
import { createHash } from "node:crypto";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { EmailSignInRateLimit } from "../../src/modules/identity/email-sign-in-rate-limit.js";
import { ConfigService } from "../../src/platform/config/config.service.js";
import { addVault, showVault } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, type FakeGoogleIdentity, startFakeGoogle } from "../support/fake-google.js";
import {
  type BrowserCredentials,
  TEST_CLIENT_ID,
  TEST_CLIENT_SECRET,
  type TestApi,
  bootApi,
  cookieNames,
  postAsBrowser,
  signInThroughGoogle,
} from "../support/sign-in.js";

/**
 * **A Session carries the Vault it shows**. Sign-in opens the
 * Account's oldest Vault and step-up never moves it.
 */
const LINK_PREFIX = "email-step-up link: ";

describeIntegration("the Vault a Session shows", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let printed: string[] = [];

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
    // Where a boot with no mail relay puts the step-up link [`step-up-doors.test.ts`].
    const write = process.stdout.write.bind(process.stdout);
    vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array, ...rest: unknown[]) => {
      if (typeof chunk === "string" && chunk.startsWith(LINK_PREFIX)) {
        printed.push(chunk.slice(LINK_PREFIX.length).trim());
        return true;
      }
      return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stdout.write);
  });

  afterEach(() => {
    api.resetRegistrationLimit();
    api.app.get(EmailSignInRateLimit).clear();
    printed = [];
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await api.close();
    await google.close();
  });

  let people = 0;
  function someone(): FakeGoogleIdentity {
    people += 1;
    return { sub: `google-sub-current-vault-${people}`, email: `vault-person${people}@example.com` };
  }

  async function signIn(identity: FakeGoogleIdentity): Promise<BrowserCredentials> {
    const { sessionCookie, csrfCookie } = await signInThroughGoogle({ api, google, identity });
    if (!sessionCookie) throw new Error("expected a session cookie");
    return { session: sessionCookie, csrf: csrfCookie, vault: await sessionVaultOf(api, sessionCookie) };
  }

  async function readSession(credentials: BrowserCredentials): Promise<{ account_id: string; vault_id: string }> {
    const response = await fetch(`${api.baseUrl}/api/auth/session`, {
      headers: { cookie: `${cookieNames(api).session}=${credentials.session}` },
    });
    expect(response.status).toBe(200);
    return (await response.json()) as { account_id: string; vault_id: string };
  }

  const hashOf = (credentials: BrowserCredentials): string =>
    createHash("sha256").update(credentials.session ?? "").digest("hex");

  async function sessionRow(credentials: BrowserCredentials): Promise<{ id: string; vault_id: string | null }> {
    const { rows } = await schema.query<{ id: string; vault_id: string | null }>(
      "select id, vault_id from sessions where token_sha256 = $1",
      [hashOf(credentials)],
    );
    const row = rows[0];
    if (!row) throw new Error("expected a session row");
    return row;
  }

  async function firstVaultOf(accountId: string): Promise<string> {
    const { rows } = await schema.query<{ id: string }>(
      "select id from vaults where account_id = $1 order by created_at, id limit 1",
      [accountId],
    );
    return rows[0]!.id;
  }

  it("sign-in lands the session on the account's first vault", async () => {
    const credentials = await signIn(someone());
    const session = await readSession(credentials);
    const first = await firstVaultOf(session.account_id);

    expect(session.vault_id).toBe(first);
    expect((await sessionRow(credentials)).vault_id).toBe(first);
  });

  it("signing in again with two vaults lands on the oldest", async () => {
    const identity = someone();
    const { account_id: accountId } = await readSession(await signIn(identity));
    const first = await firstVaultOf(accountId);
    await addVault(schema, accountId, "Home");

    const again = await signIn(identity);

    expect((await readSession(again)).vault_id).toBe(first);
    expect((await sessionRow(again)).vault_id).toBe(first);
  });

  it("google step-up keeps the session's vault", async () => {
    const identity = someone();
    const credentials = await signIn(identity);
    const { account_id: accountId } = await readSession(credentials);
    const home = await addVault(schema, accountId, "Home");
    await showVault(schema, credentials.session!, home);

    const stepUp = await signInThroughGoogle({
      api,
      google,
      identity,
      startPath: "/api/auth/google/step-up",
      sessionCookie: credentials.session,
    });

    expect(stepUp.response.status).toBe(302);
    expect(stepUp.sessionCookie).toBeUndefined();
    expect((await readSession(credentials)).vault_id).toBe(home);
  });

  it("email step-up keeps the session's vault", async () => {
    const credentials = await signIn(someone());
    const { account_id: accountId } = await readSession(credentials);
    const home = await addVault(schema, accountId, "Home");
    await showVault(schema, credentials.session!, home);

    const requested = await postAsBrowser(api, "/api/auth/step-up/email/request", { ...credentials, vault: home });
    expect(requested.status).toBe(200);
    const token = new URL(printed.at(-1) ?? "").searchParams.get("token");
    const stepUpCookie = api.app.get(ConfigService).config.stepUpCookie.name;
    const more = requested.headers
      .getSetCookie()
      .map((line) => line.split(";")[0] ?? "")
      .find((pair) => pair.startsWith(`${stepUpCookie}=`));
    const confirmed = await postAsBrowser(api, "/api/auth/step-up/email/confirm", { ...credentials, more, vault: home }, { token });

    expect(confirmed.status).toBe(200);
    expect((await readSession(credentials)).vault_id).toBe(home);
  });

});
