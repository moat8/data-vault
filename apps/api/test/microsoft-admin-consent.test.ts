import { describe, expect, it } from "vitest";
import { ApiError } from "../src/platform/http/api-error.js";
import { MicrosoftAdminConsentController } from "../src/modules/connections/microsoft-admin-consent.controller.js";
import { OauthClientRegistry } from "../src/modules/connections/oauth-clients.js";
import type { ConfigService } from "../src/platform/config/config.service.js";

const ORIGIN = "https://vault.example.test";

function controller(configured: boolean, secret = configured) {
  const config = {
    config: {
      publicOrigin: `${ORIGIN}/`,
      microsoftSourceClientId: configured ? "client-id-1" : undefined,
      microsoftSourceClientSecret: secret ? "client-secret-1" : undefined,
    },
  } as unknown as ConfigService;
  return new MicrosoftAdminConsentController(new OauthClientRegistry(config), config);
}

function fakeResponse() {
  const headers: Record<string, string> = {};
  const out: { status?: number; body?: string; headers: Record<string, string> } = { headers };
  const response = {
    status: (code: number) => void (out.status = code),
    setHeader: (name: string, value: string) => void (headers[name.toLowerCase()] = value),
    end: (body?: string) => void (out.body = body),
  };
  return { response, out };
}

function start(configured = true) {
  const { response, out } = fakeResponse();
  controller(configured).start(response);
  return out;
}

function land(query: Record<string, unknown>) {
  const { response, out } = fakeResponse();
  controller(true).landing({ query }, response);
  return out;
}

describe("microsoft admin consent", () => {
  it("start redirects to organizations, never common, with the app's static scopes and our landing", () => {
    const out = start();
    expect(out.status).toBe(302);
    expect(out.headers["cache-control"]).toBe("no-store");
    const location = new URL(out.headers.location!);
    expect(location.origin + location.pathname).toBe("https://login.microsoftonline.com/organizations/v2.0/adminconsent");
    expect([...location.searchParams.keys()]).toEqual(["client_id", "scope", "redirect_uri", "state"]);
    expect(location.searchParams.get("client_id")).toBe("client-id-1");
    expect(location.searchParams.get("scope")).toBe("https://graph.microsoft.com/.default");
    expect(location.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/api/oauth/microsoft/admin-consent`);
    expect(location.searchParams.get("state")).toMatch(/^[0-9a-f]{32}$/);
    expect(out.headers.location).not.toContain("/common/");
    expect(start().headers.location).not.toBe(out.headers.location);
  });

  it("start is 404 without the microsoft pair, and with half of it", () => {
    for (const half of [controller(false), controller(true, false)]) {
      const { response } = fakeResponse();
      try {
        half.start(response);
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(ApiError);
        expect((error as ApiError).getStatus()).toBe(404);
      }
    }
  });

  it("the landing says approved only for admin_consent=True", () => {
    const approved = land({ admin_consent: "True", tenant: "t", state: "s" });
    expect(approved.status).toBe(200);
    expect(approved.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(approved.body).toContain("Approved. People in your organisation can now connect Outlook and Teams in Moat8.");
    for (const query of [{}, { admin_consent: "False" }, { admin_consent: "true" }, { admin_consent: ["True", "x"] }, { error: "access_denied" }]) {
      const body = land(query).body!;
      expect(body, JSON.stringify(query)).toContain("Not approved. Nothing was changed.");
      expect(body).not.toContain("Approved. People");
    }
  });

  it("⚠ no query value is echoed: a script in error_description is not in the body", () => {
    const hostile = "<script>alert(1)</script>";
    for (const admin_consent of ["True", "False"]) {
      const body = land({ admin_consent, error: hostile, error_description: hostile, tenant: hostile, state: hostile }).body!;
      expect(body).not.toContain("script");
      expect(body).not.toContain("alert");
    }
    expect(land({ error_description: hostile }).body).toBe(land({}).body);
  });

  it("the landing is not cached", () => {
    expect(land({ admin_consent: "True" }).headers["cache-control"]).toBe("no-store");
    expect(land({}).headers["cache-control"]).toBe("no-store");
  });
});
