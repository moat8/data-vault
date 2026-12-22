import { afterEach, describe, expect, it, vi } from "vitest";
import { DownloadController } from "../src/platform/download.controller.js";
import type { AnalyticsService } from "../src/platform/analytics/analytics.js";
import type { ConfigService } from "../src/platform/config/config.service.js";
import { ApiError } from "../src/platform/http/api-error.js";

/**
 * **The desktop's download button, stubbed at `fetch`**.
 *
 * Unlike `oauth-token-endpoint.test.ts`, which drives a real loopback socket because it can point
 * its client at one, this handler's target is `https://api.github.com`, a fixed address by design —
 * there is no configuration seam to redirect it at a local server without inventing one nothing else
 * needs. `fetch` is global and this is the one caller of it in this class, so stubbing it is the
 * whole of the seam.
 */

const REPO = "moat8/moat8-data-vault-releases";
const RELEASES_PAGE = `https://github.com/${REPO}/releases/latest`;

function configWith(desktopReleasesRepo: string | undefined): ConfigService {
  return { config: { desktopReleasesRepo } } as unknown as ConfigService;
}

interface FakeResponse {
  readonly headers: Record<string, string>;
  statusCode: number | undefined;
  ended: boolean;
  setHeader(name: string, value: string): unknown;
  status(code: number): unknown;
  end(): unknown;
}

function fakeResponse(): FakeResponse {
  const response: FakeResponse = {
    headers: {},
    statusCode: undefined,
    ended: false,
    setHeader(name, value) {
      response.headers[name] = value;
      return response;
    },
    status(code) {
      response.statusCode = code;
      return response;
    },
    end() {
      response.ended = true;
      return response;
    },
  };
  return response;
}

function githubOk(assets: ReadonlyArray<{ name: string; browser_download_url: string }>): Response {
  return { ok: true, status: 200, json: async () => ({ assets }) } as unknown as Response;
}

function githubStatus(status: number): Response {
  return { ok: false, status, json: async () => ({}) } as unknown as Response;
}

const UNIVERSAL = { name: "Moat8-Data-Vault-0.1.3-universal.dmg", browser_download_url: "https://x.test/universal.dmg" };
const ARM64_ONLY = { name: "Moat8-Data-Vault-0.1.3-arm64.dmg", browser_download_url: "https://x.test/arm64.dmg" };

const WINDOWS = { name: "Moat8-Data-Vault-0.1.3-x64-setup.exe", browser_download_url: "https://x.test/setup.exe" };

const capture = vi.fn<AnalyticsService["capture"]>();
const analytics = { capture } as unknown as AnalyticsService;

describe("DownloadController", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    capture.mockClear();
  });

  it("sends one anonymous client_download_redirected per redirect, the fallback included", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network down")));
    const controller = new DownloadController(configWith(REPO), analytics);

    await controller.mac(fakeResponse() as never);

    expect(capture.mock.calls).toEqual([["client_download_redirected", "anonymous", { client: "desktop_mac" }]]);
  });

  it("picks the -universal.dmg over a narrower build", async () => {
    const fetchMock = vi.fn().mockResolvedValue(githubOk([ARM64_ONLY, UNIVERSAL]));
    vi.stubGlobal("fetch", fetchMock);
    const controller = new DownloadController(configWith(REPO), analytics);
    const response = fakeResponse();

    await controller.mac(response as never);

    expect(response.headers.Location).toBe(UNIVERSAL.browser_download_url);
    expect(response.statusCode).toBe(302);
    expect(response.headers["Cache-Control"]).toBe("no-store");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(capture.mock.calls).toEqual([["client_download_redirected", "anonymous", { client: "desktop_mac" }]]);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`https://api.github.com/repos/${REPO}/releases/latest`);
    expect((init.headers as Record<string, string>).accept).toBe("application/vnd.github+json");
  });

  it("falls back to any .dmg when there is no universal build", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(githubOk([ARM64_ONLY])));
    const controller = new DownloadController(configWith(REPO), analytics);
    const response = fakeResponse();

    await controller.mac(response as never);

    expect(response.headers.Location).toBe(ARM64_ONLY.browser_download_url);
  });

  it("falls back to the releases page when the release carries no .dmg at all", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(githubOk([])));
    const controller = new DownloadController(configWith(REPO), analytics);
    const response = fakeResponse();

    await controller.mac(response as never);

    expect(response.headers.Location).toBe(RELEASES_PAGE);
    expect(response.statusCode).toBe(302);
  });

  it("falls back to the releases page when GitHub is unreachable", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network down")));
    const controller = new DownloadController(configWith(REPO), analytics);
    const response = fakeResponse();

    await controller.mac(response as never);

    expect(response.headers.Location).toBe(RELEASES_PAGE);
  });

  it("falls back to the releases page when GitHub answers a non-2xx", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(githubStatus(500)));
    const controller = new DownloadController(configWith(REPO), analytics);
    const response = fakeResponse();

    await controller.mac(response as never);

    expect(response.headers.Location).toBe(RELEASES_PAGE);
  });

  it("answers one GitHub call for two requests inside the ten-minute cache", async () => {
    const fetchMock = vi.fn().mockResolvedValue(githubOk([UNIVERSAL]));
    vi.stubGlobal("fetch", fetchMock);
    const controller = new DownloadController(configWith(REPO), analytics);

    await controller.mac(fakeResponse() as never);
    await controller.mac(fakeResponse() as never);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("answers this server's own 404 when no repo is configured — never a redirect to nowhere", async () => {
    const controller = new DownloadController(configWith(undefined), analytics);

    const thrown: unknown = await controller.mac(fakeResponse() as never).catch((error: unknown) => error);

    expect(thrown).toBeInstanceOf(ApiError);
    expect((thrown as ApiError).getStatus()).toBe(404);
    expect((thrown as ApiError).getResponse()).toEqual({ error: "not_found", message: "Not found" });
    expect(capture).not.toHaveBeenCalled();
  });
});


describe("Windows desktop download", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    capture.mockClear();
  });

  it("selects the .exe from this deployment's Release and keeps both platform caches separate", async () => {
    const fetchMock = vi.fn().mockResolvedValue(githubOk([ARM64_ONLY, UNIVERSAL, WINDOWS]));
    vi.stubGlobal("fetch", fetchMock);
    const devRepo = "moat8/moat8-data-vault-dev-releases";
    const controller = new DownloadController(configWith(devRepo), analytics);
    const mac = fakeResponse();
    const windows = fakeResponse();

    await controller.mac(mac as never);
    await controller.windows(windows as never);
    await controller.windows(fakeResponse() as never);
    await controller.mac(fakeResponse() as never);

    expect(mac.headers.Location).toBe(UNIVERSAL.browser_download_url);
    expect(windows.headers.Location).toBe(WINDOWS.browser_download_url);
    expect(windows.statusCode).toBe(302);
    expect(windows.ended).toBe(true);
    expect(windows.headers["Cache-Control"]).toBe("no-store");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.every(([url]) => url === `https://api.github.com/repos/${devRepo}/releases/latest`)).toBe(true);
    expect(capture.mock.calls.map((call) => call[2])).toEqual([
      { client: "desktop_mac" }, { client: "desktop_windows" },
      { client: "desktop_windows" }, { client: "desktop_mac" },
    ]);
  });

  it.each(["no installer", "network failure", "rate limit"])("falls back to the Releases page on %s", async (failure) => {
    const fetchMock = vi.fn();
    if (failure === "network failure") fetchMock.mockRejectedValue(new Error("network down"));
    else fetchMock.mockResolvedValue(failure === "rate limit" ? githubStatus(429) : githubOk([UNIVERSAL]));
    vi.stubGlobal("fetch", fetchMock);
    const response = fakeResponse();

    await new DownloadController(configWith(REPO), analytics).windows(response as never);

    expect(response.headers.Location).toBe(RELEASES_PAGE);
    expect(response.statusCode).toBe(302);
    expect(capture.mock.calls).toEqual([["client_download_redirected", "anonymous", { client: "desktop_windows" }]]);
  });

  it("returns this server's 404 when no desktop repo is configured", async () => {
    const controller = new DownloadController(configWith(undefined), analytics);
    await expect(controller.windows(fakeResponse() as never)).rejects.toMatchObject({ status: 404 });
    expect(capture).not.toHaveBeenCalled();
  });
});
