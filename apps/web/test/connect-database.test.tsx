// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory } from "@tanstack/react-router";
import {
  AUTH_BASE_PATH,
  DASHBOARD_API_BASE_PATH,
  MAX_DATABASE_CA_BYTES,
  type CatalogSourceWire,
  type DashboardConnectionsResponseWire,
  type SourceInstallGuideWire,
} from "@moat8/contract";
import { createQueryClient } from "../src/api/query-client.js";
import { copy } from "../src/copy.js";
import { resetPollRegime } from "../src/dashboard/poll.js";
import { createAppRouter } from "../src/router.js";

/**
 * **Connecting a database with a login**.
 *
 * The third panel, keyed on `connect_via: "direct_connection"`: the guide beside the form, the paste
 * box that fills the fields in the browser and never sends the string, a body carried field by field,
 * and a refusal composed with the port the form holds. The Source below is made up, so a passing test
 * proves the panel is keyed on the connect path and takes the guide and the password's label from the
 * catalog rather than from a Source it knows.
 */

const SESSION = {
  account_id: "b2f1e1a4-0000-4000-8000-000000000001",
  vault_id: "b2f1e1a4-0000-4000-8000-000000000002",
  expires_at: "2027-01-01T00:00:00.000Z",
};

const SOURCE_TYPE = "a-database-you-log-into";
const CONNECTION_ID = "b2f1e1a4-0000-4000-8000-000000000004";

const INSTALL: SourceInstallGuideWire = {
  heading: "Make a role that only reads",
  lede: "A login, and a way in.",
  app_url: null,
  steps: [{ text: "**Setup.** Run this as the owner. Select **Host**.", link: null, warning: null, note: { text: "Choose **No TLS** only with SSH.", copyable: null }, copyable: "CREATE ROLE reader;" }],
  missing_grants_repair: "Grant it more.",
  credential_label: "Role password",
  credential_hint: "The password of the role above.",
  read_only_note: "This one only reads.",
};

function aDatabaseSource(): CatalogSourceWire {
  return {
    source_type: SOURCE_TYPE,
    display_name: "Datastore",
    blurb: "The first rows of what you pick.",
    auth_kind: "a-kind-the-app-never-reads",
    connect_via: "direct_connection",
    install: INSTALL,
    disconnect_note: null,
    repair_note: null,
    connect_note: null,
    pairing: null,
    admissions: null,
    scopes: [],
    read_only: false,
    config_schema: { type: "object", properties: { rowLimit: { type: "integer", default: 5000 } } },
    available: true,
    unavailable_reason: null,
    account_nameless: false,
    repairable: true,
    experimental: false,
    needs_own_oauth_client: false,
    needs_instance_address: false,
    needs_client_id: false,
    oauth_redirect_uri: null,
  };
}

function noConnections(): DashboardConnectionsResponseWire {
  return { plan: {plan: "free" as const, connection_limit: 3, connection_usage: 0, over_limit: false, effective_until: null, next_change_at: null, server_time: "2026-10-15T00:00:00.000Z"}, vault: { line: { kind: "cold" }, poll_interval_seconds: 45 }, connections: [] };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** What the key's ensure was asked, once per call — the switch's one write. */
let ensured: string[] = [];

/** A synthetic key: its body is not a real key, and nothing here parses it. */
const VAULT_KEYS = {
  current: {
    public_key: "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAACAQCsynthetic moat8-data-vault@moat8.example",
    fingerprint: `SHA256:${"k".repeat(43)}`,
    created_at: "2026-09-15T00:00:00.000Z",
  },
  previous: null,
};

function serve(options: { connect?: () => Response } = {}) {
  const written: Record<string, unknown>[] = [];
  ensured = [];
  vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
    const path = String(input);
    if (path === `${AUTH_BASE_PATH}/session`) return Promise.resolve(json(SESSION));
    if (path === `${DASHBOARD_API_BASE_PATH}/catalog`) return Promise.resolve(json({ sources: [aDatabaseSource()] }));
    if (path === `${DASHBOARD_API_BASE_PATH}/connections`) return Promise.resolve(json(noConnections()));
    if (path === `${DASHBOARD_API_BASE_PATH}/connections/database`) {
      written.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return Promise.resolve(options.connect?.() ?? json({ connection_id: CONNECTION_ID }, 201));
    }
    if (path === `${DASHBOARD_API_BASE_PATH}/vault/ssh-key` && init?.method === "POST") {
      ensured.push(path);
      return Promise.resolve(json(VAULT_KEYS));
    }
    return Promise.resolve(json({ error: "not_found", message: "no handler" }, 404));
  });
  return written;
}

function renderApp() {
  const queryClient = createQueryClient();
  const router = createAppRouter(queryClient, {
    history: createMemoryHistory({ initialEntries: [`/sources/new/${SOURCE_TYPE}`] }),
  });
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn());
  vi.stubGlobal("scrollTo", () => {});
  document.cookie = "session_csrf=a-token-for-the-double-submit";
  vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  resetPollRegime();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement;

async function pasteHost(value: string) {
  return fireEvent.paste(await screen.findByLabelText(copy.databaseConnect.hostLabel), {
    clipboardData: { getData: () => value },
  });
}

describe("the database panel", () => {
  it("explains a full plan, retains the database login, and retries the same connection", async () => {
    let full = true;
    const written = serve({connect: () => full
      ? json({error: "connection_limit_reached", message: "limit", details: {plan: "free", connection_limit: 3, connection_usage: 3, connections_path: "/app/", billing_path: "/app/billing"}}, 409)
      : json({connection_id: CONNECTION_ID}, 201)});
    const router = renderApp();
    fireEvent.change(await screen.findByLabelText(copy.databaseConnect.hostLabel), {target: {value: "db.example.test"}});
    fireEvent.change(field(copy.databaseConnect.databaseLabel), {target: {value: "shop"}});
    fireEvent.change(field(copy.databaseConnect.userLabel), {target: {value: "reader"}});
    fireEvent.change(field(INSTALL.credential_label), {target: {value: "retained-password"}});
    fireEvent.click(screen.getByRole("button", {name: copy.sourceConnect.connect}));
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", expect.stringContaining("three sources"));
    expect(field(INSTALL.credential_label).value).toBe("retained-password");
    expect(screen.getByRole("link", {name: "Manage sources"}).getAttribute("href")).toBe("/app/");
    full = false;
    fireEvent.click(screen.getByRole("button", {name: copy.sourceConnect.connect}));
    await waitFor(() => expect(router.state.location.pathname).toContain(CONNECTION_ID));
    expect(written[1]).toEqual(written[0]);
  });

  it("draws the guide with no app button, and the form's own direct line", async () => {
    serve();
    renderApp();

    expect(await screen.findByText(INSTALL.heading, {}, { timeout: 5000 })).toBeTruthy();
    expect(screen.getByText("Setup.", { selector: "b" }).className).toBe("");
    expect(screen.getByText("Host", { selector: "b" }).className).toContain("providerLabel");
    expect(screen.getByText("No TLS", { selector: "b" })).toBeTruthy();
    expect(screen.getByText("No TLS", { selector: "b" }).className).toContain("providerLabel");
    expect(screen.queryByText(/\*\*No TLS\*\*/)).toBeNull();
    expect(screen.getByText(copy.databaseConnect.direct)).toBeTruthy();
    expect(screen.queryByRole("link", { name: /open/i })).toBeNull();
    expect(field(INSTALL.credential_label).type).toBe("password");
  });

  it("fills the database fields by pasting into Host and sends nothing until Connect", async () => {
    const written = serve();
    renderApp();

    expect(await pasteHost("postgresql://reader:p a'ss\"w\\d@db.example.test:6432/shop?application_name=x")).toBe(false);
    expect(field(copy.databaseConnect.hostLabel).value).toBe("db.example.test");
    expect(field(copy.databaseConnect.portLabel).value).toBe("6432");
    expect(field(copy.databaseConnect.databaseLabel).value).toBe("shop");
    expect(field(copy.databaseConnect.userLabel).value).toBe("reader");
    expect(field(INSTALL.credential_label).value).toBe(`p a'ss"w\\d`);
    expect(screen.getByRole("status").textContent).toBe(`${copy.databaseConnect.pasteFilled} ${copy.databaseConnect.pasteIgnored}`);
    expect(written).toEqual([]);
  });

  it.each(["db.example.test", "127.0.0.1", "::1", "postgres"])("leaves native Host pasting for %s", async (hostname) => {
    serve();
    renderApp();
    expect(await pasteHost(hostname)).toBe(true);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it.each([
    "postgres://u:secret@db1.example.test,db2.example.test/shop",
    "postgres://u:secret@db.example.test/shop\npostgres://u:p@other.example.test/shop",
    "host=db.example.test port=bad password=secret",
  ])("refuses an unreadable configuration without putting secrets into Host or changing typed fields: %s", async (value) => {
    const written = serve();
    renderApp();
    fireEvent.change(await screen.findByLabelText(copy.databaseConnect.hostLabel), { target: { value: "typed.example.test" } });
    fireEvent.change(field(copy.databaseConnect.databaseLabel), { target: { value: "typed_db" } });
    expect(await pasteHost(value)).toBe(false);
    expect(screen.getByText(copy.databaseConnect.pasteUnreadable)).toBeTruthy();
    expect(field(copy.databaseConnect.hostLabel).value).toBe("typed.example.test");
    expect(field(copy.databaseConnect.databaseLabel).value).toBe("typed_db");
    expect(written).toEqual([]);
  });

  it("sends the login field by field — the password untrimmed — and goes to the new Source's page", async () => {
    const written = serve();
    const router = renderApp();

    fireEvent.change(await screen.findByLabelText(copy.databaseConnect.hostLabel), { target: { value: " db.example.test " } });
    fireEvent.change(field(copy.databaseConnect.databaseLabel), { target: { value: "shop" } });
    fireEvent.change(field(copy.databaseConnect.userLabel), { target: { value: "reader" } });
    fireEvent.change(field(INSTALL.credential_label), { target: { value: " spaced " } });
    fireEvent.click(screen.getByRole("button", { name: copy.sourceConnect.connect }));

    await waitFor(() => expect(written).toHaveLength(1));
    expect(written[0]).toEqual({
      source_type: SOURCE_TYPE,
      config: {},
      database: {
        host: "db.example.test",
        port: 5432,
        name: "shop",
        user: "reader",
        password: " spaced ",
        tls: { mode: "verify-full" },
        ssh: null,
      },
    });
    await waitFor(() => expect(router.state.location.pathname).toContain(CONNECTION_ID));
  });

  it("names the refusal with the port the form holds", async () => {
    serve({ connect: () => json({ error: "request_failed", message: "x", details: { reason: "host_unreachable" } }, 409) });
    renderApp();

    fireEvent.change(await screen.findByLabelText(copy.databaseConnect.hostLabel), { target: { value: "db.example.test" } });
    fireEvent.change(field(copy.databaseConnect.portLabel), { target: { value: "6543" } });
    fireEvent.change(field(copy.databaseConnect.databaseLabel), { target: { value: "shop" } });
    fireEvent.change(field(copy.databaseConnect.userLabel), { target: { value: "reader" } });
    fireEvent.change(field(INSTALL.credential_label), { target: { value: "pw" } });
    fireEvent.click(screen.getByRole("button", { name: copy.sourceConnect.connect }));

    const sentence = copy.databaseConnect.refused("host_unreachable", { host: "db.example.test", port: 6543, tlsMode: "verify-full", tunnelled: false });
    expect(await screen.findByText(sentence)).toBeTruthy();
    expect(sentence).toContain("6543");
    // Every field stays as it was: nothing was written, and the person fixes one thing.
    expect(field(copy.databaseConnect.hostLabel).value).toBe("db.example.test");
  });
});

/**
 * **The TLS section**: the mode, the CA box and
 * their pairs, checked at the field before anything is sent; the paste box's `sslmode` applied; the
 * TLS refusals composed with the typed host.
 */
describe("the database panel's TLS section", () => {
  // A self-signed P-256 test CA, minted by `apps/api/test/support/mint-certificate.ts`.
  const CA = [
    "-----BEGIN CERTIFICATE-----",
    "MIIBbDCCARKgAwIBAgIQEXiWk4WXNDlF9E+jIcTs1DAKBggqhkjOPQQDAjAWMRQw",
    "EgYDVQQDDAtXZWIgVGVzdCBDQTAeFw0yNjA5MTQxMzA4NTlaFw0zNjA5MTIxMzA4",
    "NTlaMBYxFDASBgNVBAMMC1dlYiBUZXN0IENBMFkwEwYHKoZIzj0CAQYIKoZIzj0D",
    "AQcDQgAEoTKzMM3GFb+sl0mXJm9b3qiLk1LsGhC/MZodNVGGPQ7NZwD/OpU2OlVT",
    "HyoE7MqPBnrpgCHLw2boUDwPBYZzuqNCMEAwDwYDVR0TAQH/BAUwAwEB/zAOBgNV",
    "HQ8BAf8EBAMCAQYwHQYDVR0OBBYEFJFBsBorlCUmg0Pd1tCxL7npiJ9vMAoGCCqG",
    "SM49BAMCA0gAMEUCIGLlqrwsU7nPdknIJTQJN0sqe78tPcQ4vIqjYAFC3uv2AiEA",
    "irB1z06UwiQgARduUxiF8u+BzYLalszxBkIttWjl/RQ=",
    "-----END CERTIFICATE-----",
    "",
  ].join("\n");

  async function fillTheLogin() {
    fireEvent.change(await screen.findByLabelText(copy.databaseConnect.hostLabel), { target: { value: "db.example.test" } });
    fireEvent.change(field(copy.databaseConnect.databaseLabel), { target: { value: "shop" } });
    fireEvent.change(field(copy.databaseConnect.userLabel), { target: { value: "reader" } });
    fireEvent.change(field(INSTALL.credential_label), { target: { value: "pw" } });
  }

  const mode = () => screen.getByLabelText(copy.databaseConnect.tlsLabel) as HTMLSelectElement;
  const caBox = () => screen.queryByLabelText(copy.databaseConnect.caLabel) as HTMLTextAreaElement | null;
  const openCa = () => fireEvent.click(screen.getByRole("checkbox", { name: copy.databaseConnect.caSwitch }));
  const offered = () => [...mode().options].map((option) => option.value);
  const connectNow = () => fireEvent.click(screen.getByRole("button", { name: copy.sourceConnect.connect }));

  it("offers the three modes off a tunnel, verify-full chosen, and custom CA hidden by default", async () => {
    serve();
    renderApp();
    await fillTheLogin();

    expect(offered()).toEqual(["encrypt", "verify-ca", "verify-full"]);
    expect(mode().value).toBe("verify-full");
    expect([...mode().options].map((option) => option.text)).toEqual([
      copy.databaseConnect.tlsModes.encrypt,
      copy.databaseConnect.tlsModes["verify-ca"],
      copy.databaseConnect.tlsModes["verify-full"],
    ]);
    expect(caBox()).toBeNull();
    expect(screen.getByText(copy.databaseConnect.caTrustHint)).toBeTruthy();
  });

  it("sends verify-full with the CA pasted", async () => {
    const written = serve();
    renderApp();
    await fillTheLogin();

    openCa();
    fireEvent.change(caBox()!, { target: { value: CA } });
    connectNow();
    await waitFor(() => expect(written).toHaveLength(1));
    expect((written[0] as { database: { tls: unknown } }).database.tls).toEqual({ mode: "verify-full", ca: CA });
  });

  it.each(["verify-ca", "verify-full"])("uses standard trust for %s without a custom CA", async (tlsMode) => {
    const written = serve();
    renderApp();
    await fillTheLogin();
    fireEvent.change(mode(), { target: { value: tlsMode } });
    expect(caBox()).toBeNull();
    connectNow();
    await waitFor(() => expect(written).toHaveLength(1));
    expect((written[0] as { database: { tls: unknown } }).database.tls).toEqual({ mode: tlsMode });
  });

  it("requires a certificate when custom CA is enabled", async () => {
    const written = serve();
    renderApp();
    await fillTheLogin();
    openCa();
    connectNow();
    expect(await screen.findByText(copy.databaseConnect.caMissing)).toBeTruthy();
    expect(written).toEqual([]);
  });

  it("keeps pasted text but sends no CA after switching custom CA off", async () => {
    const written = serve();
    renderApp();
    await fillTheLogin();
    openCa();
    fireEvent.change(caBox()!, { target: { value: CA } });
    openCa();
    expect(caBox()).toBeNull();
    openCa();
    expect(caBox()!.value).toBe(CA);
    openCa();
    connectNow();
    await waitFor(() => expect(written).toHaveLength(1));
    expect((written[0] as { database: { tls: unknown } }).database.tls).toEqual({ mode: "verify-full" });
  });

  it.each(["verify-ca", "verify-full"])("loads a PEM certificate file for %s and submits it", async (tlsMode) => {
    const written = serve();
    renderApp();
    await fillTheLogin();
    fireEvent.change(mode(), { target: { value: tlsMode } });
    openCa();
    fireEvent.change(screen.getByLabelText(copy.databaseConnect.caFileLabel), { target: { files: [new File([CA], "root.crt", { type: "application/x-pem-file" })] } });
    await waitFor(() => expect(caBox()!.value).toBe(CA));
    connectNow();
    await waitFor(() => expect(written).toHaveLength(1));
    expect((written[0] as { database: { tls: unknown } }).database.tls).toEqual({ mode: tlsMode, ca: CA });
  });

  it("rejects a private-key file and does not reuse the previous valid CA", async () => {
    const written = serve();
    renderApp();
    await fillTheLogin();
    openCa();
    fireEvent.change(caBox()!, { target: { value: CA } });
    fireEvent.change(screen.getByLabelText(copy.databaseConnect.caFileLabel), { target: { files: [new File(["-----BEGIN PRIVATE KEY-----\nMIGH\n-----END PRIVATE KEY-----"], "root.pem")] } });
    expect(await screen.findByText(copy.databaseConnect.caRefused("private_key"))).toBeTruthy();
    expect(caBox()!.value).toBe("");
    connectNow();
    expect(await screen.findByText(copy.databaseConnect.caMissing)).toBeTruthy();
    expect(written).toEqual([]);
  });

  it("rejects an oversized certificate file before reading it", async () => {
    const written = serve();
    renderApp();
    await fillTheLogin();
    openCa();
    const file = new File(["x".repeat(MAX_DATABASE_CA_BYTES + 1)], "root.pem");
    fireEvent.change(screen.getByLabelText(copy.databaseConnect.caFileLabel), { target: { files: [file] } });
    expect(await screen.findByText(copy.databaseConnect.caRefused("too_large"))).toBeTruthy();
    connectNow();
    expect(await screen.findByText(copy.databaseConnect.caMissing)).toBeTruthy();
    expect(written).toEqual([]);
  });

  it("names a private key in the CA box at the field, and sends nothing", async () => {
    const written = serve();
    renderApp();
    await fillTheLogin();

    openCa();
    fireEvent.change(caBox()!, { target: { value: `${CA}-----BEGIN PRIVATE KEY-----\nMIGH\n-----END PRIVATE KEY-----\n` } });
    connectNow();

    expect(await screen.findByText(copy.databaseConnect.caRefused("private_key"))).toBeTruthy();
    expect(written).toEqual([]);
  });

  it("encrypt takes no CA: the box goes, and what was typed in it is not sent", async () => {
    const written = serve();
    renderApp();
    await fillTheLogin();

    openCa();
    fireEvent.change(caBox()!, { target: { value: CA } });
    fireEvent.change(mode(), { target: { value: "encrypt" } });
    expect(caBox()).toBeNull();
    connectNow();

    await waitFor(() => expect(written).toHaveLength(1));
    expect((written[0] as { database: { tls: unknown } }).database.tls).toEqual({ mode: "encrypt" });
  });

  it("applies a pasted sslmode: verify-ca and verify-full kept, require left at the default", async () => {
    serve();
    renderApp();


    await pasteHost("host=db.example.test dbname=shop user=reader sslmode=verify-ca");
    expect(mode().value).toBe("verify-ca");
    await pasteHost("postgresql://reader@db.example.test/shop?sslmode=require");
    expect(mode().value).toBe("verify-full");
    await pasteHost("host=db.example.test dbname=shop user=reader sslmode=verify-full");
    expect(mode().value).toBe("verify-full");
  });

  it("a pasted sslmode=disable shows No TLS with why it is refused off a bastion, and sends nothing", async () => {
    const written = serve();
    renderApp();

    await pasteHost("host=db.example.test dbname=shop user=reader password=pw sslmode=disable");

    expect(mode().value).toBe("off");
    expect(screen.getByText(copy.databaseConnect.tlsOffNeedsBastion)).toBeTruthy();
    connectNow();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(written).toEqual([]);

    // Another choice, and *No TLS* is no longer offered.
    fireEvent.change(mode(), { target: { value: "encrypt" } });
    expect(offered()).toEqual(["encrypt", "verify-ca", "verify-full"]);
    expect(screen.queryByText(copy.databaseConnect.tlsOffNeedsBastion)).toBeNull();
  });

  it("names the typed host when the certificate is not issued for it", async () => {
    serve({ connect: () => json({ error: "request_failed", message: "x", details: { reason: "tls_name_mismatch" } }, 409) });
    renderApp();
    await fillTheLogin();
    connectNow();

    const sentence = copy.databaseConnect.refused("tls_name_mismatch", { host: "db.example.test", port: 5432, tlsMode: "verify-full", tunnelled: false });
    expect(await screen.findByText(sentence)).toBeTruthy();
    expect(sentence).toContain("db.example.test");
  });
});

describe("the database refusals' sentences", () => {
  const typed = { host: "db.example.test", port: 5432, tlsMode: "verify-full", tunnelled: false } as const;

  it("says the server may require TLS on login_not_allowed only when No TLS was chosen", () => {
    expect(copy.databaseConnect.refused("login_not_allowed", { ...typed, tlsMode: "off" })).toMatch(/may require TLS\.$/);
    expect(copy.databaseConnect.refused("login_not_allowed", typed)).not.toContain("TLS");
  });

  it("has a host-free floor for a name mismatch", () => {
    expect(copy.databaseConnect.refused("tls_name_mismatch", { ...typed, host: "" })).toBe(copy.sourceConnect.refused("tls_name_mismatch"));
  });

  it("tells a server with no TLS apart from one whose certificate is not trusted", () => {
    expect(copy.databaseConnect.refused("tls_unavailable", typed)).toContain("does not offer TLS");
    expect(copy.databaseConnect.refused("tls_untrusted", typed)).toContain("an intermediate alone is not enough");
  });
});

/**
 * **The SSH section**: the switch makes the Vault's
 * key (ensure) and shows it with the line built from the typed database host and port; the first Connect
 * through a bastion answers with its host key, drawn with *Trust and connect*, which sends the same
 * login with that fingerprint; the tunnelled sentences replace the direct ones.
 */
describe("the database panel's SSH section", () => {
  const HOST_KEY = { fingerprint: `SHA256:${"h".repeat(43)}`, key_type: "ssh-ed25519", changed: false };
  const hostKeyRefusal = () => json({ error: "request_failed", message: "x", details: { reason: "ssh_host_key_unconfirmed", ...HOST_KEY } }, 409);

  async function fillATunnelledLogin(host = "db.internal.example") {
    fireEvent.change(await screen.findByLabelText(copy.databaseConnect.hostLabel), { target: { value: host } });
    fireEvent.change(field(copy.databaseConnect.databaseLabel), { target: { value: "shop" } });
    fireEvent.change(field(copy.databaseConnect.userLabel), { target: { value: "reader" } });
    fireEvent.change(field(INSTALL.credential_label), { target: { value: "pw" } });
    fireEvent.click(screen.getByLabelText(copy.databaseConnect.sshSwitch));
    fireEvent.change(await screen.findByLabelText(copy.databaseConnect.sshHostLabel), { target: { value: "bastion.example.test" } });
    fireEvent.change(field(copy.databaseConnect.sshUserLabel), { target: { value: "moat8" } });
  }
  const connectNow = () => fireEvent.click(screen.getByRole("button", { name: copy.sourceConnect.connect }));

  it("makes the Vault's key when turned on, and shows it with the line for the typed database", async () => {
    serve();
    renderApp();
    await fillATunnelledLogin();

    expect(await screen.findByText(VAULT_KEYS.current.public_key)).toBeTruthy();
    expect(ensured).toHaveLength(1);
    expect(screen.getByText(copy.vaultKey.fingerprint(VAULT_KEYS.current.fingerprint))).toBeTruthy();
    expect(screen.getByLabelText(copy.databaseConnect.sshLineLabel).textContent).toBe(
      `restrict,port-forwarding,permitopen="db.internal.example:5432",command="/bin/false" ${VAULT_KEYS.current.public_key}`,
    );
    expect(screen.getByText(copy.databaseConnect.tunnel)).toBeTruthy();
    expect(screen.queryByText(copy.databaseConnect.direct)).toBeNull();
  });

  it("writes an IPv6 database host in brackets in the line", async () => {
    serve();
    renderApp();
    await fillATunnelledLogin("2001:db8::10");

    await screen.findByText(VAULT_KEYS.current.public_key);
    expect(screen.getByLabelText(copy.databaseConnect.sshLineLabel).textContent).toContain('permitopen="[2001:db8::10]:5432"');
  });

  it("keeps custom CA and SSH settings when a JDBC URL fills Host and applies its TLS mode", async () => {
    serve();
    renderApp();
    await fillATunnelledLogin();
    fireEvent.change(screen.getByLabelText(copy.databaseConnect.tlsLabel), { target: { value: "verify-full" } });
    fireEvent.click(screen.getByRole("checkbox", { name: copy.databaseConnect.caSwitch }));
    fireEvent.change(screen.getByLabelText(copy.databaseConnect.caLabel), { target: { value: "saved certificate" } });

    expect(await pasteHost("jdbc:postgresql://reader:secret@localhost:6432/shop?sslmode=verify-ca")).toBe(false);
    expect(field(copy.databaseConnect.hostLabel).value).toBe("localhost");
    expect((screen.getByLabelText(copy.databaseConnect.tlsLabel) as HTMLSelectElement).value).toBe("verify-ca");
    expect(field(copy.databaseConnect.caLabel).value).toBe("saved certificate");
    expect((screen.getByRole("checkbox", { name: copy.databaseConnect.caSwitch }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText(copy.databaseConnect.sshSwitch) as HTMLInputElement).checked).toBe(true);
    expect(field(copy.databaseConnect.sshHostLabel).value).toBe("bastion.example.test");
    expect(field(copy.databaseConnect.sshUserLabel).value).toBe("moat8");
    expect(screen.getByText(copy.databaseConnect.pasteFilled)).toBeTruthy();
  });

  it("offers No TLS through the bastion", async () => {
    serve();
    renderApp();
    await fillATunnelledLogin();

    const modes = [...(screen.getByLabelText(copy.databaseConnect.tlsLabel) as HTMLSelectElement).options].map((option) => option.value);
    expect(modes).toEqual(["off", "encrypt", "verify-ca", "verify-full"]);
    expect((screen.getByLabelText(copy.databaseConnect.tlsLabel) as HTMLSelectElement).value).toBe("off");
    expect(screen.getByText(copy.databaseConnect.tlsOffHint)).toBeTruthy();
    fireEvent.click(screen.getByLabelText(copy.databaseConnect.sshSwitch));
    expect((screen.getByLabelText(copy.databaseConnect.tlsLabel) as HTMLSelectElement).value).toBe("verify-full");
    expect(screen.queryByText(copy.databaseConnect.tlsOffNeedsBastion)).toBeNull();
  });

  it.each(["certificate", "explicit mode", "pasted configuration"])("keeps TLS when SSH is enabled after %s", async (configured) => {
    serve();
    renderApp();
    const tls = await screen.findByLabelText(copy.databaseConnect.tlsLabel) as HTMLSelectElement;
    if (configured === "certificate") {
      fireEvent.click(screen.getByRole("checkbox", { name: copy.databaseConnect.caSwitch }));
      fireEvent.change(screen.getByLabelText(copy.databaseConnect.caLabel), { target: { value: "certificate text" } });
    } else if (configured === "explicit mode") {
      fireEvent.change(tls, { target: { value: "encrypt" } });
      fireEvent.change(tls, { target: { value: "verify-full" } });
    } else {
      await pasteHost("host=db.example.test dbname=shop sslmode=require");
    }
    fireEvent.click(screen.getByLabelText(copy.databaseConnect.sshSwitch));
    expect(tls.value).toBe("verify-full");
  });

  it("opens the lock-down block for the typed user and database", async () => {
    serve();
    renderApp();
    await fillATunnelledLogin();
    await screen.findByText(VAULT_KEYS.current.public_key);

    fireEvent.click(screen.getByRole("button", { name: copy.databaseConnect.lockDown }));

    expect(screen.getByText(/Match User moat8/).textContent).toContain("PermitOpen db.internal.example:5432");
  });

  it("sends the bastion, then trusts the key it showed and sends the login again with its fingerprint", async () => {
    let calls = 0;
    const written = serve({ connect: () => (++calls === 1 ? hostKeyRefusal() : json({ connection_id: CONNECTION_ID }, 201)) });
    const router = renderApp();
    await fillATunnelledLogin();
    await screen.findByText(VAULT_KEYS.current.public_key);
    connectNow();

    expect(
      await screen.findByText(copy.databaseConnect.hostKey(HOST_KEY.fingerprint, "ED25519", "/etc/ssh/ssh_host_ed25519_key.pub")),
    ).toBeTruthy();
    expect(screen.queryByText(copy.databaseConnect.hostKeyChanged)).toBeNull();
    expect((written[0]?.database as { ssh: unknown }).ssh).toEqual({ host: "bastion.example.test", port: 22, user: "moat8" });

    fireEvent.click(screen.getByRole("button", { name: copy.databaseConnect.trust }));

    await waitFor(() => expect(written).toHaveLength(2));
    expect((written[1]?.database as { ssh: unknown }).ssh).toEqual({
      host: "bastion.example.test",
      port: 22,
      user: "moat8",
      host_key: HOST_KEY.fingerprint,
    });
    await waitFor(() => expect(router.state.location.pathname).toContain(CONNECTION_ID));
  });

  it("withdraws the question when a field changes", async () => {
    serve({ connect: hostKeyRefusal });
    renderApp();
    await fillATunnelledLogin();
    await screen.findByText(VAULT_KEYS.current.public_key);
    connectNow();
    await screen.findByRole("button", { name: copy.databaseConnect.trust });

    fireEvent.change(field(copy.databaseConnect.sshUserLabel), { target: { value: "someone-else" } });

    await waitFor(() => expect(screen.queryByRole("button", { name: copy.databaseConnect.trust })).toBeNull());
  });

  it("says the bastion's own sentence when the guard refused the bastion's address", async () => {
    serve({ connect: () => json({ error: "request_failed", message: "x", details: { reason: "host_refused" } }, 409) });
    renderApp();
    await fillATunnelledLogin();
    await screen.findByText(VAULT_KEYS.current.public_key);
    connectNow();

    expect(
      await screen.findByText(
        copy.databaseConnect.refused("host_refused", { host: "db.internal.example", port: 5432, tlsMode: "verify-full", tunnelled: true }),
      ),
    ).toBeTruthy();
  });

  it("says No TLS is the fix for a server behind the bastion that offers none", () => {
    const tunnelled = copy.databaseConnect.refused("tls_unavailable", { host: "db", port: 5432, tlsMode: "verify-full", tunnelled: true });
    expect(tunnelled).toContain("Choose No TLS");
    const direct = copy.databaseConnect.refused("tls_unavailable", { host: "db", port: 5432, tlsMode: "verify-full", tunnelled: false });
    expect(direct).not.toContain("Choose No TLS");
    expect(copy.databaseConnect.refused("host_refused", { host: "db", port: 5432, tlsMode: "verify-full", tunnelled: true })).toContain(
      "The SSH server resolves",
    );
  });
});
