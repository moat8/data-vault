/**
 * The port between the orchestration and the connection's cost (ports & adapters).
 *
 * A **metered** link must not trigger an automatic download: it clamps the effective Update Mode
 * down to `notify` and the UI explains why, offering the manual `Download & Install` as an override. This port is the one question the orchestration asks — "is this connection metered?" —
 * phrased in the app's own language and naming NO Electron type. The whole clamp UI is built and
 * driven by it, dormant until a native adapter answers `true`.
 *
 * TODO(metered): real detection is DEFERRED. True metered detection on macOS needs
 * `NWPathMonitor.isExpensive` / `.isConstrained` — there is no built-in Electron API, and desktop
 * Chromium's `navigator.connection` cannot tell Wi-Fi from cellular (a false sense of protection).
 * So the production stub returns `false` — never metered — and the ladder behaves as if the link is
 * always unmetered. Wire a native `NWPathMonitor` adapter in here to make the clamp real; the rest
 * of the UI already reacts to whatever this returns.
 */
export interface Network {
  /** Whether the current connection is metered — clamps the effective Update Mode to `notify`. */
  isMetered(): boolean;
}

/** The prod `Network`: detection is deferred (see the TODO above), so it always reports unmetered. */
export function electronNetwork(): Network {
  return { isMetered: () => false };
}
