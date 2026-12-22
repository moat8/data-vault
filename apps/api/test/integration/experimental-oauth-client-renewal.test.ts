import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import { CredentialStore } from "../../src/modules/connections/credential-store.js";
import { revealSourceSecret } from "../../src/modules/connections/source-credential.js";
import { CREDENTIAL_RENEWAL, type CredentialRenewal } from "../../src/modules/ingestion/credential-renewal.js";
import type { AuthKind } from "../../src/modules/ingestion/auth-kind.js";
import { airtableSource } from "../../src/modules/ingestion/sources/airtable/native-source.js";
import { MONDAY } from "../../src/modules/ingestion/sources/monday/monday.js";
import { zoomSource } from "../../src/modules/ingestion/sources/zoom/native-source.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { defineExperimentalSource, type ExperimentalSourceRow } from "../../src/modules/ingestion/vendored/experimental-source.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { createTestAccount } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeDoorkeeper, startFakeDoorkeeper } from "../support/fake-doorkeeper.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **A renewal test per Source, with a rotated refresh token and the own client written back**. `own-oauth-client.test.ts` proves the platform's
 * whole BYOC contract against a provider that does not rotate (`fake-source-provider.ts` — "Google
 * does not rotate; this issuer does not either"). Airtable and monday's own docs say their refresh
 * token rotates on every use, and this is the seam that would miss
 * it: `credential-renewal.ts`'s `refreshToken: renewed.refreshToken ?? refreshToken` only fires when
 * a real rotating provider actually sends a new one. `fake-doorkeeper.ts` is that provider — the same
 * one `credential-renewal.test.ts` already proved rotation safety against, mounted here once per
 * Source under its own client pair, with the AuthKind's own client-auth style (Basic for Airtable and
 * Zoom, body for monday) exercised through the real `clientFrom` the provider judges every request by.
 *
 * This file starts from a Connection already bound
 * (`beginConnect` + `completeConnect`. because what is under
 * test is the renewal. not the browser round trip.
 */

const OWN = {
  airtable: { clientId: "person-airtable-client", clientSecret: "person-airtable-secret" },
  zoom: { clientId: "person-zoom-client", clientSecret: "person-zoom-secret" },
  monday: { clientId: "person-monday-client", clientSecret: "person-monday-secret" },
} as const;

describeIntegration("an experimental OAuth Source renews with its own client and a rotated refresh token", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let airtableDoorkeeper: FakeDoorkeeper;
  let zoomDoorkeeper: FakeDoorkeeper;
  let mondayDoorkeeper: FakeDoorkeeper;

  /**
   * The real row's `AuthKind` — Basic or body client auth, `oauthClient: {from: "connection"}`, and
   * nothing else about it changed — under a test-only source type, pointed at this Source's own fake
   * token endpoint instead of the real provider. `SourceCatalog.onModuleInit` already registers
   * `airtable`/`zoom`/`monday` themselves, so this
   * file proves the same `AuthKind` shape under a name nothing else claims rather than colliding with it.
   */
  const pointedAt = (row: ExperimentalSourceRow, doorkeeper: FakeDoorkeeper): ExperimentalSourceRow => {
    if (row.authKind.kind !== "oauth2-refresh") throw new Error(`${row.sourceType} is not oauth2-refresh`);
    return {
      ...row,
      sourceType: `${row.sourceType}-renewal-test`,
      authKind: { ...row.authKind, authorizationEndpoint: `${doorkeeper.url}/authorize`, tokenEndpoint: `${doorkeeper.url}/token`, apiHosts: [doorkeeper.host] },
    };
  };

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    airtableDoorkeeper = await startFakeDoorkeeper(OWN.airtable);
    zoomDoorkeeper = await startFakeDoorkeeper(OWN.zoom);
    mondayDoorkeeper = await startFakeDoorkeeper(OWN.monday);
    api = await bootApi({ schema: schema.name, googleUrl: google.url });

    const registry = api.app.get(SourceRegistry);
    if (airtableSource.authKind.kind !== "oauth2-refresh") throw new Error("Airtable must retain OAuth refresh");
    registry.register({
      ...airtableSource,
      sourceType: "airtable-renewal-test",
      budget: { [airtableDoorkeeper.host]: Object.values(airtableSource.budget)[0]! },
      authKind: { ...airtableSource.authKind, authorizationEndpoint: `${airtableDoorkeeper.url}/authorize`, tokenEndpoint: `${airtableDoorkeeper.url}/token`, apiHosts: [airtableDoorkeeper.host] },
    });
    if (zoomSource.authKind.kind !== "oauth2-refresh") throw new Error("Zoom must retain OAuth refresh");
    registry.register({
      ...zoomSource,
      sourceType: "zoom-renewal-test",
      instructions: undefined,
      budget: { [zoomDoorkeeper.host]: Object.values(zoomSource.budget)[0]! },
      authKind: { ...zoomSource.authKind, authorizationEndpoint: `${zoomDoorkeeper.url}/authorize`, tokenEndpoint: `${zoomDoorkeeper.url}/token`, apiHosts: [zoomDoorkeeper.host] },
    });
    registry.register(defineExperimentalSource(pointedAt(MONDAY, mondayDoorkeeper), { backendDir: "" }));
  });

  afterEach(() => {
    api.resetRegistrationLimit();
  });

  afterAll(async () => {
    await api?.close();
    await airtableDoorkeeper?.close();
    await zoomDoorkeeper?.close();
    await mondayDoorkeeper?.close();
    await google?.close();
  });

  let seq = 0;
  /**
   * A Vault with one active Connection, its own client sealed beside a live pair, as a completed
   * connect would leave it.
   */
  const aConnection = async (sourceType: string, own: { readonly clientId: string; readonly clientSecret: string }, doorkeeper: FakeDoorkeeper) => {
    seq += 1;
    const fixture = await createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `${sourceType}-renewal-${seq}-${newUuidV7()}`, email: `${sourceType}-renewal-${seq}@example.com` },
    });
    const lifecycle = api.app.get(ConnectionLifecycleService);
    const pair = doorkeeper.grant();
    const started = await lifecycle.beginConnect(fixture.scope, { sourceType, typedName: `${sourceType} test`, config: {} });
    const connection = await lifecycle.completeConnect(fixture.scope, started.id, {
      providerAccountId: `${sourceType}-account`,
      accountName: null,
      nameEntersPath: false,
      credentialOwnerId: null,
      credential: {
        kind: "oauth2-refresh",
        secret: JSON.stringify({ accessToken: pair.accessToken, refreshToken: pair.refreshToken, clientId: own.clientId, clientSecret: own.clientSecret }),
      },
    });
    return { scope: fixture.scope, connectionId: connection.id, connectedAt: connection.connectedAt, refreshToken: pair.refreshToken };
  };

  const documentOf = async (scope: Awaited<ReturnType<typeof aConnection>>["scope"], connectionId: string) => {
    const credential = await api.app.get(CredentialStore).open(scope, connectionId);
    return credential && (JSON.parse(revealSourceSecret(credential)) as { accessToken: string; refreshToken: string; clientId: string; clientSecret: string });
  };

  it.each([
    ["airtable", OWN.airtable, () => airtableDoorkeeper, "basic"] as const,
    ["zoom", OWN.zoom, () => zoomDoorkeeper, "basic"] as const,
    ["monday", OWN.monday, () => mondayDoorkeeper, "body"] as const,
  ])("%s renews with its own client (%s auth) and stores the rotated refresh token", async (baseSourceType, own, doorkeeperOf, clientAuth) => {
    const sourceType = `${baseSourceType}-renewal-test`;
    const doorkeeper = doorkeeperOf();
    const { scope, connectionId, connectedAt, refreshToken: before } = await aConnection(sourceType, own, doorkeeper);
    const refreshesBefore = doorkeeper.refreshes();
    const authKind = api.app.get(SourceRegistry).require(sourceType).authKind as AuthKind;

    const renewed = await api.app.get<CredentialRenewal>(CREDENTIAL_RENEWAL).renew({
      scope,
      connectionId,
      episode: connectedAt,
      authKind,
      current: (await api.app.get(CredentialStore).open(scope, connectionId))!,
      probe: async () => undefined,
    });

    // Exactly one POST rotated the pair.
    expect(doorkeeper.refreshes()).toBe(refreshesBefore + 1);
    const request = doorkeeper.tokenRequests.at(-1)!;
    expect(request.grant_type).toBe("refresh_token");
    expect(request.refresh_token).toBe(before);
    // The client reached the token endpoint the declared way: in the body, or not at all in it
    // (Basic goes in the `Authorization` header, which `fake-doorkeeper.ts`'s own `tokenRequests`
    // — the form alone — never carries; the provider having accepted the request at all is the rest
    // of the proof, since it knows only this Connection's own pair).
    if (clientAuth === "body") {
      expect(request.client_id).toBe(own.clientId);
      expect(request.client_secret).toBe(own.clientSecret);
    } else {
      expect(request.client_id).toBeUndefined();
      expect(request.client_secret).toBeUndefined();
    }

    const after = await documentOf(scope, connectionId);
    expect(after?.refreshToken).not.toBe(before);
    expect(after?.accessToken).toBe(JSON.parse(revealSourceSecret(renewed.credential)).accessToken);
    // The own client rides back unchanged, beside the rotated tokens.
    expect(after).toMatchObject({ clientId: own.clientId, clientSecret: own.clientSecret });
  });
});
