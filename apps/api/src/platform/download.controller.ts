import { Controller, Get, Logger, Res } from "@nestjs/common";
import { DOWNLOAD_MAC_API_PATH, DOWNLOAD_WINDOWS_API_PATH } from "@moat8/contract";
import { AnalyticsService } from "./analytics/analytics.js";
import { ConfigService } from "./config/config.service.js";
import { ApiError } from "./http/api-error.js";
import { Public } from "./http/public.decorator.js";

const CACHE_TTL_MS = 10 * 60 * 1000;
const GITHUB_TIMEOUT_MS = 5000;

/** Duck-typed, like `OauthCallbackController`: this file depends on the platform, not on Express. */
interface HttpResponse {
  status(code: number): unknown;
  setHeader(name: string, value: string): unknown;
  end(): unknown;
}

interface GithubAsset {
  readonly name?: unknown;
  readonly browser_download_url?: unknown;
}

interface GithubRelease {
  readonly assets?: unknown;
}

interface CachedResolution {
  readonly url: string;
  readonly expiresAt: number;
}

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/**
 * `GET /api/download/{mac,windows}` — the desktop download buttons, resolved to an Installer on every
 * request.
 *
 * The published asset carries its version — `Moat8-Data-Vault-0.1.3-universal.dmg` — so there is
 * no fixed file URL a link could hold that would still be right one Release later. This route asks
 * GitHub which Release is current and redirects to its `.dmg` or `.exe`, because the shape
 * already answers every failure mode that
 * matters: a stale cache costs nothing, and an unreachable GitHub degrades to one extra click on the
 * Releases page rather than a dead button.
 *
 * ## Where this differs from the prototype
 *
 * - **The repo is configuration, not a constant** (`DESKTOP_RELEASES_REPO`), because this server
 *   answers for two Flavors on two domains  and the prototype answered for only one.
 * - **Unset means this server's own `404`**, not a hard-coded repo. `CLI_INSTALL_ROUTE` one layer up
 *   (`apps/web/src/routing/api-prefixes.ts`) follows the identical rule for the identical reason:
 *   never a redirect to nowhere.
 * - **The cache lives on this instance**, not behind a shared store: a Nest provider is a singleton
 *   per process, so the ten minutes GitHub's rate limit needs is ten minutes per replica, which is
 *   the same bound the prototype had with one process.
 */
@Controller()
export class DownloadController {
  readonly #config: ConfigService;
  readonly #analytics: AnalyticsService;
  readonly #logger = new Logger(DownloadController.name);
  readonly #cache = new Map<"mac" | "windows", CachedResolution>();

  constructor(config: ConfigService, analytics: AnalyticsService) {
    this.#config = config;
    this.#analytics = analytics;
  }

  @Public(
    "a download button carries no session and the target is a public release asset — there is nothing here for a " +
      "credential to protect",
  )
  @Get(DOWNLOAD_MAC_API_PATH)
  async mac(@Res() response: HttpResponse): Promise<void> {
    await this.#redirect(response, "mac");
  }

  @Public("a download button carries no session and the target is a public release asset")
  @Get(DOWNLOAD_WINDOWS_API_PATH)
  async windows(@Res() response: HttpResponse): Promise<void> {
    await this.#redirect(response, "windows");
  }

  async #redirect(response: HttpResponse, platform: "mac" | "windows"): Promise<void> {
    const repo = this.#config.config.desktopReleasesRepo;
    // Unset = this server's own 404, never a redirect built from nothing.
    if (repo === undefined) throw new ApiError(404, "not_found", "Not found");

    let target = `https://github.com/${repo}/releases/latest`;
    try {
      target = await this.#resolveUrl(repo, platform);
    } catch (cause) {
      // GitHub unreachable, rate-limited, or a Release shaped unexpectedly: the Releases page is one
      // extra click, not a dead button.
      this.#logger.warn(`could not resolve ${repo}'s latest ${platform} Installer, falling back to its releases page: ${describe(cause)}`);
    }

    // No-store: the target names a version, so a cached redirect would pin a returning visitor to
    // whatever build happened to be current the day their browser cached it.
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Location", target);
    response.status(302);
    response.end();
    // Anonymous: the button is pressed from the signed-out landing as often as from the dashboard, and
    // this route reads no session to tell them apart.
    this.#analytics.capture("client_download_redirected", "anonymous", {
      client: platform === "mac" ? "desktop_mac" : "desktop_windows",
    });
  }

  async #resolveUrl(repo: string, platform: "mac" | "windows"): Promise<string> {
    const now = Date.now();
    const cached = this.#cache.get(platform);
    if (cached !== undefined && cached.expiresAt > now) return cached.url;

    // GitHub allows 60 unauthenticated calls an hour per caller IP, and in production that IP is
    // this whole site's traffic behind one edge. Ten minutes of cache collapses a burst of visitors
    // into one call, and a stale answer costs nothing — it still points at a real build.
    const response = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: { accept: "application/vnd.github+json", "user-agent": "moat8-space" },
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`github releases responded ${response.status}`);

    const release = (await response.json()) as GithubRelease;
    const assets = Array.isArray(release.assets) ? (release.assets as GithubAsset[]) : [];
    // The universal .dmg is what a Release ships; any other .dmg is a fallback so a one-off
    // arch-specific build still gives the visitor something to install.
    const asset =
      platform === "windows"
        ? assets.find((item) => String(item.name ?? "").endsWith(".exe"))
        : assets.find((item) => String(item.name ?? "").endsWith("-universal.dmg")) ??
          assets.find((item) => String(item.name ?? "").endsWith(".dmg"));
    const url = typeof asset?.browser_download_url === "string" ? asset.browser_download_url : undefined;
    if (url === undefined) throw new Error(`latest release carries no ${platform} Installer`);

    this.#cache.set(platform, { url, expiresAt: now + CACHE_TTL_MS });
    return url;
  }
}
