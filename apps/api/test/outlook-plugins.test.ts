import { describe, expect, it } from "vitest";
import { outlookCalendarSource } from "../src/modules/ingestion/sources/outlook-calendar/outlook-calendar.js";
import { outlookMailSource } from "../src/modules/ingestion/sources/outlook-mail/outlook-mail.js";
import { vendoredWorkerPolicyOf } from "../src/modules/ingestion/vendored/vendored-extractor.js";

/** What the two native Outlook Sources declare, held against each other. */
const BOTH = [outlookMailSource, outlookCalendarSource] as const;

describe("the two Outlook plugins", () => {
  it("both declare a census, byObject, a 30 min floor, no long reads, not experimental", () => {
    for (const plugin of BOTH) {
      expect(plugin.enumeration).toEqual({ kind: "census" });
      expect(plugin.prepare).toBe("byObject");
      expect(plugin.minReadInterval).toEqual({ floorMs: 1_800_000, passMultiple: 0 });
      expect(plugin.longReads).toBe(false);
      expect(plugin.experimental).toBe(false);
    }
  });

  it("both pace graph.microsoft.com on one quota with the same numbers", () => {
    expect(outlookMailSource.budget).toEqual({
      "graph.microsoft.com": { quota: "graph-outlook", capacity: 40, refillPerMinute: 600, costPerCall: 1 },
    });
    expect(outlookCalendarSource.budget).toEqual(outlookMailSource.budget);
  });

  it("both use the microsoft client on the common endpoints", () => {
    for (const plugin of BOTH) {
      expect(plugin.authKind).toMatchObject({
        kind: "oauth2-refresh",
        authorizationEndpoint: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
        tokenEndpoint: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
        apiHosts: ["graph.microsoft.com"],
      });
    }
  });

  it("mail asks Mail.Read, calendar asks Calendars.Read, neither asks the other's", () => {
    const scopesOf = (plugin: (typeof BOTH)[number]): readonly string[] => {
      if (plugin.authKind.kind !== "oauth2-refresh") throw new Error("oauth2-refresh expected");
      return plugin.authKind.scopes;
    };
    expect(scopesOf(outlookMailSource)).toEqual(["offline_access", "User.Read", "Mail.Read"]);
    expect(scopesOf(outlookCalendarSource)).toEqual(["offline_access", "User.Read", "Calendars.Read"]);
    expect(scopesOf(outlookMailSource)).not.toContain("Calendars.Read");
    expect(scopesOf(outlookCalendarSource)).not.toContain("Mail.Read");
  });

  it("both hand the connect screen the admin-consent start link", () => {
    for (const plugin of BOTH) expect(plugin.display.connectNote?.copyablePath).toBe("/api/oauth/microsoft/admin-consent/start");
  });

  it("neither is vendored", () => {
    for (const plugin of BOTH) expect(vendoredWorkerPolicyOf(plugin.extractor)).toBeUndefined();
  });

  it("neither needs an own OAuth client", () => {
    for (const plugin of BOTH) {
      if (plugin.authKind.kind !== "oauth2-refresh") throw new Error("oauth2-refresh expected");
      expect(plugin.authKind.oauthClient).toEqual({ from: "config", key: "microsoft" });
    }
  });
});
