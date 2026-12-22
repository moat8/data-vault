import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import esbuild from "esbuild";
import { desktopServerConfig, loadEnv } from "./env.mjs";

/**
 * Bundle the Electron main process and preload to CommonJS, and copy the renderer.
 *
 * `client-core` is bundled into the main process rather than resolved from `node_modules`,
 * so a packaged app has no workspace layout to reproduce at runtime.
 *
 * The main process is compiled *for* a Flavor: the row `MOAT8_FLAVOR` selects from
 * `flavors.cjs` is `define`d into the bundle as `__MOAT8_FLAVOR__`, so the default server, update feed
 * and app identity come from the build. `.env` can override the default server and hide its controls. The
 * renderer never sees it — everything it needs arrives over IPC.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const app = path.resolve(here, "..");
const repo = path.resolve(app, "../..");
const outDir = path.join(app, "dist");

const { selectFlavor, platformFlavor } = createRequire(import.meta.url)("../flavors.cjs");
loadEnv();
const flavor = selectFlavor();
const serverConfig = desktopServerConfig(flavor.baseUrl);

const alias = {
  "@moat8/client-core": path.join(repo, "packages/client-core/src/index.ts"),
  "@moat8/contract": path.join(repo, "packages/contract/src/index.ts"),
};

/**
 * Produce `dist/renderer/` — the one place that owns "how the UI is built". The renderer is a
 * React + TypeScript app now, so this bundles `main.tsx` (and React with it) into a single
 * self-contained IIFE at `dist/renderer/renderer.js`. IIFE, not ESM: an ES module over `file://`
 * trips Electron's CORS, so the page loads one classic script instead. The static shell
 * (`index.html`) and the stylesheet are copied alongside it unchanged.
 */
export async function buildRenderer() {
  const rendererOut = path.join(outDir, "renderer");
  fs.mkdirSync(rendererOut, { recursive: true });
  await esbuild.build({
    entryPoints: { "renderer/renderer": path.join(app, "src/renderer/main.tsx") },
    outdir: outDir,
    platform: "browser",
    format: "iife",
    target: "es2022",
    bundle: true,
    jsx: "automatic",
    logLevel: "info",
  });
  for (const file of ["index.html", "styles.css"]) {
    fs.copyFileSync(path.join(app, "src/renderer", file), path.join(rendererOut, file));
  }
}

await esbuild.build({
  entryPoints: {
    "main/main": path.join(app, "src/main/main.ts"),
    "main/preload": path.join(app, "src/preload.ts"),
  },
  outdir: outDir,
  outExtension: { ".js": ".cjs" },
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  // Electron provides its own `electron` module at runtime.
  external: ["electron"],
  alias,
  // Resolve on the running OS so Windows cross-builds from macOS use the Windows profile too.
  define: {
    __MOAT8_FLAVOR__: JSON.stringify(flavor),
    __MOAT8_WINDOWS_FLAVOR__: JSON.stringify(platformFlavor(flavor, "win32")),
    __MOAT8_SERVER_CONFIG__: JSON.stringify(serverConfig),
  },
  logLevel: "info",
});

await buildRenderer();

// The tray icon is loaded from disk at runtime, so it has to ship inside `dist/`.
const assetsOut = path.join(outDir, "assets");
fs.mkdirSync(assetsOut, { recursive: true });
fs.copyFileSync(path.join(app, flavor.iconsDir, "icon.png"), path.join(assetsOut, "app.png"));
// Both pairs travel with every build: the tray set is shared by the Flavors, and `trayAsset()`
// picks the template glyph or the colour mark at runtime from the Flavor and `app.isPackaged`
//. Leaving one out would hand some build a missing file, which `nativeImage`
// reports as an empty icon rather than as an error.
for (const file of ["tray.png", "tray@2x.png", "tray-dev.png", "tray-dev@2x.png"]) {
  const source = path.join(app, "build", file);
  if (!fs.existsSync(source)) {
    throw new Error(`missing ${file} — run \`node scripts/make-icons.mjs\` first`);
  }
  fs.copyFileSync(source, path.join(assetsOut, file));
}

process.stdout.write(`Bundled desktop (${flavor.id}: ${flavor.name} → ${serverConfig.defaultBaseUrl}, server controls: ${serverConfig.serverConfigurable}) into ${outDir}\n`);
