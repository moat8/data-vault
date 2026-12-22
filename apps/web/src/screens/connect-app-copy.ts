import { copy } from "../copy.js";

/** The app reports its OS; older links and sign-in returns use the browser's platform. */
export function connectAppCopy(platform?: string, browserPlatform = globalThis.navigator?.platform ?? "") {
  const mac = platform === "darwin" || (platform === undefined && /Mac/i.test(browserPlatform));
  const machine = mac ? "Mac" : "computer";
  return {
    ...copy.connectApp,
    title: copy.connectApp.title(machine),
    defaultName: copy.connectApp.defaultName(machine),
    signInTitle: copy.connectApp.signInTitle(machine),
    connectedLine: copy.connectApp.connectedLine(machine),
    connectedNoSourceLine: copy.connectApp.connectedNoSourceLine(machine),
  };
}
