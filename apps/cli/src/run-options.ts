import type { ServiceHost } from "./service/index.js";
import type { UpdateHost } from "./update/host.js";

/**
 * The parts of the machine `run()` reaches that a test replaces, handed to every command beside its
 * context. Each defaults to the real thing; production code never passes one.
 */
export interface RunOptions {
  /** The service manager behind `install` / `uninstall` (`launchctl`, `systemctl`, `loginctl`). */
  serviceHost?: ServiceHost;
  /**
   * Self-update's contact with the machine, for `watch`: which binary this process is, the download,
   * the darwin signature check (`codesign`), the swap's renames, when the first check runs.
   */
  updateHost?: UpdateHost;
}
