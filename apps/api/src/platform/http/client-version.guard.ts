import { Injectable } from "@nestjs/common";
import { DEVICE_API_BASE_PATH } from "@moat8/contract";
import type { CanActivate, ExecutionContext } from "@nestjs/common";
import { ConfigService } from "../config/config.service.js";
import { ApiError } from "./api-error.js";
import { pathnameOf } from "./route-pattern.js";

/**
 * **The client version floor the server never had**.
 *
 * Every Device request already carries `x-moat8-client-version` and the prototype ignores it. Below
 * a configured floor this answers **`426`** with `{"error": "client_too_old"}`, which the client
 * turns into its blocking update prompt.
 *
 * It exists because the desktop's `policy.json` kill-switch only *nags*: below `minSupportedVersion`
 * it shows a banner, **disables** in-session auto-install (`desktop-app.ts:331` gates it behind
 * `!blocking`) and keeps syncing, so a user who ignores the banner calls the old API forever.
 * Without this, "everyone reinstalls once" rests on asking.
 *
 * ## Three decisions worth stating, because each looks like an omission
 *
 * 1. **It applies to the Device API surface (`/api/device`) and to nothing else.** The dashboard is a
 *    browser served from our own origin; it cannot be out of date, and a floor there would lock a
 *    person out of the very screen that explains the problem. Redeem is included even though it is
 *    `@Public()`: enrollment is the earliest and kindest moment to say "update first".
 * 2. **A missing or unreadable header is ignored, not refused.** An "agent" *is* a Device
 *     and a third-party one never sends our header; refusing it would break every
 *    integration to force an update our own clients need. The floor is a compatibility control, not
 *    a security control — it cannot be, since the value it reads is supplied by the caller.
 * 3. **At or above the floor the header is ignored entirely** — it is not logged, not stored and not
 *    used to vary behaviour. One comparison, one outcome.
 */

export const CLIENT_VERSION_HEADER = "x-moat8-client-version";

/** The surface the floor applies to — `/api/device`, and `/api/device/…`, and no other prefix. */
export function isDeviceApiPath(pathname: string): boolean {
  return pathname === DEVICE_API_BASE_PATH || pathname.startsWith(`${DEVICE_API_BASE_PATH}/`);
}

/**
 * `1.2.3` → `[1, 2, 3]`; `v0.1` → `[0, 1]`. Anything that does not begin with a number is
 * `undefined`, which every caller reads as "no opinion" rather than as "too old".
 *
 * A trailing pre-release or build suffix (`1.2.3-beta.1`) is **dropped**, so `1.2.3-beta` compares
 * equal to `1.2.3`. Semver would sort the pre-release lower; that precision would buy a way to
 * block a beta of the version we are asking people to install, which is the opposite of the point.
 */
export function parseClientVersion(raw: unknown): number[] | undefined {
  const text = typeof raw === "string" ? raw.trim() : Array.isArray(raw) ? String(raw[0] ?? "").trim() : "";
  const match = /^v?(\d+(?:\.\d+)*)/.exec(text);
  if (!match?.[1]) return undefined;
  return match[1].split(".").map(Number);
}

/** Negative, zero or positive, comparing segment by segment with a missing segment as `0`. */
export function compareClientVersions(left: readonly number[], right: readonly number[]): number {
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

interface HttpRequest {
  readonly url: string;
  readonly headers: Record<string, string | string[] | undefined>;
}

@Injectable()
export class ClientVersionFloorGuard implements CanActivate {
  readonly #config: ConfigService;

  constructor(config: ConfigService) {
    this.#config = config;
  }

  canActivate(context: ExecutionContext): boolean {
    if (context.getType() !== "http") return true;

    const floor = parseClientVersion(this.#config.config.minClientVersion);
    if (!floor) return true;

    const request = context.switchToHttp().getRequest<HttpRequest>();
    if (!isDeviceApiPath(pathnameOf(request.url))) return true;

    const presented = parseClientVersion(request.headers[CLIENT_VERSION_HEADER]);
    if (!presented) return true;
    if (compareClientVersions(presented, floor) >= 0) return true;

    throw new ApiError(426, "client_too_old", "This client is too old to talk to this server", {
      // `snake_case` by hand: an `ApiError` envelope is passed through by `WireExceptionFilter`
      // untouched, and the outbound wire-case interceptor does not run on the exception path.
      minimum_client_version: this.#config.config.minClientVersion,
    });
  }
}
