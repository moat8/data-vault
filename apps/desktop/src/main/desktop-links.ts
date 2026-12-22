import { parseEnrollLink } from "./enroll-link.js";

/** Electron's OS entry points, kept independent of the store and renderer for regression tests. */
interface LinkApp {
  requestSingleInstanceLock(): boolean;
  quit(): void;
  on(event: "open-url", listener: (event: { preventDefault(): void }, url: string) => void): unknown;
  on(event: "second-instance", listener: (event: unknown, argv: string[]) => void): unknown;
}

export function installDesktopLinks(options: {
  app: LinkApp;
  platform: string;
  argv: readonly string[];
  scheme: string;
  receive(url: string, arrivedAt: number): void;
  activate(): void;
}): boolean {
  const { app, platform, argv, scheme, receive, activate } = options;
  if (platform === "win32") {
    // The lock is scoped by Electron's userData: prod, dev and source profiles stay independent.
    // Claim it before main opens logs or configuration; a second launch must not write either.
    if (!app.requestSingleInstanceLock()) {
      app.quit();
      return false;
    }
    const handBack = (args: readonly string[]): boolean => {
      const links = args.filter((arg) => parseEnrollLink(arg, scheme) !== null);
      for (const url of links) receive(url, Date.now());
      return links.length !== 0;
    };
    app.on("second-instance", (_event, args) => {
      if (!handBack(args)) activate();
    });
    handBack(argv);
  }
  // macOS delivers open-url before ready; main buffers the URL with this original arrival time.
  app.on("open-url", (event, url) => {
    event.preventDefault();
    receive(url, Date.now());
  });
  return true;
}
