import { DOWNLOAD_MAC_PATH, DOWNLOAD_WINDOWS_PATH } from "@moat8/contract";

/**
 * **Where the desktop app is downloaded from**.
 *
 * A same-origin path, not a URL that leaves the app. `GET /download/mac` is answered by `apps/api`
 * (`DownloadController`), which asks GitHub which Release is current — because every published
 * asset carries its version (`Moat8-Data-Vault-0.1.3-universal.dmg`) and no fixed link would
 * stay right past the next one — caches the answer for ten minutes, and redirects straight to the
 * `.dmg`. Not a `href` this app builds and forgets: it is a route this app's own server owns.
 *
 * ## The dev-Flavor gap this closes
 *
 *  A same-origin path has no such problem.
 */
export const DESKTOP_DOWNLOAD_URL = DOWNLOAD_MAC_PATH;
export const WINDOWS_DOWNLOAD_URL = DOWNLOAD_WINDOWS_PATH;
