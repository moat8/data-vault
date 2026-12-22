/**
 * `Chrome on macOS` from a raw `User-Agent`, for the Settings screen's sessions list. A plain
 * substring match: order matters, because Edge and Opera also say `Chrome`, and Chrome also says
 * `Safari`. `null` for either half it cannot name — the screen says so in its own words.
 */
// ponytail: substring match, no UA library; swap for one if the list starts misnaming browsers people use.
const BROWSERS: ReadonlyArray<readonly [RegExp, string]> = [
  [/Edg\//, "Edge"],
  [/OPR\/|Opera/, "Opera"],
  [/Firefox\/|FxiOS\//, "Firefox"],
  [/Chrome\/|CriOS\//, "Chrome"],
  [/Safari\//, "Safari"],
];

const SYSTEMS: ReadonlyArray<readonly [RegExp, string]> = [
  [/iPhone|iPad|iPod/, "iOS"],
  [/Android/, "Android"],
  [/CrOS/, "ChromeOS"],
  [/Mac OS X|Macintosh/, "macOS"],
  [/Windows/, "Windows"],
  [/Linux/, "Linux"],
];

export interface BrowserSystem {
  readonly browser: string | null;
  readonly system: string | null;
}

export function browserAndSystem(userAgent: string | null): BrowserSystem {
  const ua = userAgent ?? "";
  return {
    browser: BROWSERS.find(([pattern]) => pattern.test(ua))?.[1] ?? null,
    system: SYSTEMS.find(([pattern]) => pattern.test(ua))?.[1] ?? null,
  };
}
