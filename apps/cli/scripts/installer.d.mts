// Types for `installer.mjs`, so the TypeScript tests can import it. Keep in step with the script.
import type { Flavor } from "../flavors.cjs";

/** The Installer's file name in the build output and on every Release: `install.sh`. */
export declare const INSTALLER_FILE: "install.sh";

/** The Installer for `flavor`, as the text of a POSIX `sh` script. */
export declare function renderInstaller(flavor: Flavor): string;

/** Write the Installer for `flavor` into `dir` as `install.sh`; returns its path. */
export declare function writeInstaller(flavor: Flavor, dir: string): string;
