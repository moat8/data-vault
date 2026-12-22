import { catalogSourceSchema } from "@moat8/contract";
import { describe, expect, it } from "vitest";
import { type CatalogEntry, catalogEntryToWire } from "../src/modules/ingestion/source-catalog.js";

/**
 * ⚠ **The class of bug this file exists for: `GET /catalog` hand-writes its JSON body.**
 *
 * It has to. The body carries a generated JSON Schema, and the global
 * `CamelCaseToSnakeCaseInterceptor` would rewrite `additionalProperties` to `additional_properties`
 * and turn a valid document into a broken one [`connections.controller.ts`]. The cost was that
 * **any field added to `CatalogEntry` silently never reached the wire**, undetected until this
 * mapping made it a compile error.
 *
 * Two things now notice. `catalogEntryToWire` is built from a mapped type over `keyof CatalogEntry`
 * with `-?`, so a new field stops the file compiling until somebody names it; and this file
 * asserts that the names it produces are exactly `catalogSourceSchema`'s keys, which is the half a
 * type cannot see — a field mapped to a wire name the contract does not have would compile happily.
 */

const AN_ENTRY: CatalogEntry = {
  operationPermissions: undefined,
  sourceType: "google_drive",
  displayName: "Google Drive",
  blurb: "Your documents and spreadsheets, as text files.",
  authKind: "oauth2-refresh",
  connectVia: "oauth_redirect",
  install: null,
  disconnectNote: null,
  repairNote: null,
  connectNote: null,
  pairing: null,
  admissions: null,
  scopes: ["https://www.googleapis.com/auth/drive.readonly"],
  readOnly: true,
  configSchema: { type: "object", additionalProperties: false },
  available: true,
  unavailableReason: null,
  accountNameless: false,
  repairable: true,
  experimental: false,
  needsOwnOauthClient: false,
  needsInstanceAddress: false,
  needsClientId: false,
  oauthRedirectUri: null,
};

describe("catalogEntryToWire", () => {
  it("serialises every field of a CatalogEntry, and exactly the contract's fields", () => {
    const wire = catalogEntryToWire(AN_ENTRY);

    expect(Object.keys(wire).sort()).toEqual(Object.keys(catalogSourceSchema.shape).sort());
    // And the same count as the entry it came from: a field mapped twice, or dropped, shows here.
    expect(Object.keys(wire)).toHaveLength(Object.keys(AN_ENTRY).length);
  });

  it("produces a body the contract's own strict schema accepts", () => {
    expect(() => catalogSourceSchema.parse(catalogEntryToWire(AN_ENTRY))).not.toThrow();
  });

  it("carries `connect_via`, so the SPA never has to read `auth_kind`", () => {
    // `auth_kind` is the AuthKind *vocabulary*. branching on it in
    // `apps/web` would make adding a Source an edit there. A closed two-member enum derived server-side keeps the vocabulary on this side —
    // and `null` is the third answer, *this build has written no creation path*.
    expect(catalogEntryToWire(AN_ENTRY).connect_via).toBe("oauth_redirect");
    expect(catalogEntryToWire({ ...AN_ENTRY, connectVia: "pasted_token" }).connect_via).toBe("pasted_token");
    expect(catalogEntryToWire({ ...AN_ENTRY, connectVia: null }).connect_via).toBeNull();
  });

  it("carries `not_connectable`, the third unavailability reason, past the contract's own schema", () => {
    const wire = catalogEntryToWire({
      ...AN_ENTRY,
      connectVia: null,
      available: false,
      unavailableReason: "not_connectable",
    });

    expect(() => catalogSourceSchema.parse(wire)).not.toThrow();
    expect(wire.unavailable_reason).toBe("not_connectable");
  });

  it("carries `switched_off`, the fourth unavailability reason [airweave-all-sources spec §2]", () => {
    const wire = catalogEntryToWire({ ...AN_ENTRY, available: false, unavailableReason: "switched_off" });

    expect(() => catalogSourceSchema.parse(wire)).not.toThrow();
    expect(wire.unavailable_reason).toBe("switched_off");
  });

  it("carries `account_nameless`, so the connect screen knows when to ask for a name", () => {
    // A Source whose account is a bare
    // number — Fathom's user id — gets a name field on its connect form, and the SPA learns that from
    // this boolean rather than from a list of source types.
    expect(catalogEntryToWire(AN_ENTRY).account_nameless).toBe(false);
    const nameless = catalogEntryToWire({ ...AN_ENTRY, accountNameless: true });
    expect(nameless.account_nameless).toBe(true);
    expect(() => catalogSourceSchema.parse(nameless)).not.toThrow();
  });

  it("carries `repairable`, so a Source that cannot be repaired draws no repair at all", () => {
    // A Source whose account is a credential fingerprint can only be
    // repaired by the very key that died, so the SPA is told to draw no *Reconnect* — from this
    // boolean rather than from a list of source types.
    expect(catalogEntryToWire(AN_ENTRY).repairable).toBe(true);
    const unrepairable = catalogEntryToWire({ ...AN_ENTRY, repairable: false });
    expect(unrepairable.repairable).toBe(false);
    expect(() => catalogSourceSchema.parse(unrepairable)).not.toThrow();
  });

  it("forwards config_schema verbatim, keywords and all", () => {
    // The whole reason this route steps outside the case edge. A mapping that ran values through
    // the interceptor would produce `additional_properties` and a JSON Schema nothing can read.
    const wire = catalogEntryToWire(AN_ENTRY);

    expect(JSON.stringify(wire.config_schema)).toContain("additionalProperties");
    expect(JSON.stringify(wire.config_schema)).not.toContain("additional_properties");
  });
});
