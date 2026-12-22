import { createRequire } from "node:module";
import type { FlavorTable } from "../flavors.cjs";
import type { BuildInfo } from "./flavor.js";

/**
 * The build this process is — for an **unbundled** run: the tests, `node dist/main.js`.
 *
 * Such a run has no build to be *for*, so it is the `prod` row, whatever `MOAT8_FLAVOR` says, and it
 * reports `package.json`'s version, read from the same file a build reads. Both paths below resolve
 * from `src/` and from `dist/` alike, which sit side by side under `apps/cli`.
 *
 * ⚠ **The bundle never contains this file.** `scripts/bundle.mjs` loads a generated module in its
 * place that exports the same `BUILD_INFO` as a literal — the Flavor row `MOAT8_FLAVOR` selected and
 * that build's version — which is how a dev binary is `moat8-dev` with no way to be talked out of it.
 * So: keep this module to the one export, and never import anything *from* it but `BUILD_INFO`.
 */

const require = createRequire(import.meta.url);
const table = require("../flavors.cjs") as FlavorTable;
const manifest = require("../package.json") as { version: string };

export const BUILD_INFO: BuildInfo = { flavor: table.flavors.prod, version: manifest.version };
