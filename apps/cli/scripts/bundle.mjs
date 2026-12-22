import fs from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import esbuild from "esbuild";
import { buildPaths, selectBuild } from "./flavor.mjs";

/**
 * Bundle the CLI into one CommonJS file, compiled *for* one Flavor.
 *
 * CommonJS, not ESM, because that is what Node's single-executable format accepts as its
 * entry. Dependencies are bundled rather than shipped alongside, so the finished binary is
 * genuinely one file with nothing to install next to it.
 *
 * The build is baked in: `src/build-info.ts` — which, in an unbundled run, reads the prod row and
 * `package.json` at runtime — is replaced by a generated module exporting the row `MOAT8_FLAVOR`
 * selects and that build's version as a literal. So a dev bundle *is* `moat8-dev`, against
 * its configured server, at `X.Y.Z-dev.N`, and carries none of the table's other rows, no path to
 * `package.json`, and no `import.meta` (which CommonJS does not have).
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const app = path.resolve(here, "..");
const repo = path.resolve(app, "../..");

const BUILD_INFO_MODULE = path.join(app, "src/build-info.ts");

/**
 * Bundle for the Flavor `env` selects (`MOAT8_FLAVOR`; unset is prod, unknown throws), by default to
 * that Flavor's own `buildPaths(flavor).bundle`, so a prod and a dev bundle never overwrite each
 * other. Nothing is written unless the build was baked in. Returns the path written and the build —
 * `{ flavor, version }` — so a caller names its own output from the same selection rather than
 * making another.
 */
export async function bundle({ outfile, env = process.env } = {}) {
  const build = selectBuild(env);
  outfile ??= buildPaths(build.flavor).bundle;
  let baked = false;

  const result = await esbuild.build({
    entryPoints: [path.join(app, "src/main.ts")],
    outfile,
    write: false,
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node20",
    minify: false,
    sourcemap: false,
    // Build from package *sources*, so a binary never lags behind a built dist.
    alias: {
      "@moat8/client-core": path.join(repo, "packages/client-core/src/index.ts"),
      "@moat8/contract": path.join(repo, "packages/contract/src/index.ts"),
    },
    plugins: [
      {
        name: "moat8-cli-build-info",
        setup(esbuildContext) {
          esbuildContext.onLoad({ filter: /[\\/]build-info\.ts$/ }, (args) => {
            if (path.resolve(args.path) !== BUILD_INFO_MODULE) return undefined;
            baked = true;
            return { contents: `export const BUILD_INFO = ${JSON.stringify(build)};\n`, loader: "js" };
          });
        },
      },
    ],
    logLevel: "info",
  });

  // A bundle that never met `build-info.ts` would silently be the unbundled prod build with a
  // runtime read that cannot work under CommonJS — the one thing this step exists to prevent.
  if (!baked) throw new Error(`${path.relative(app, BUILD_INFO_MODULE)} was not in the bundle — the build was not baked in`);
  for (const output of result.outputFiles) {
    fs.mkdirSync(path.dirname(output.path), { recursive: true });
    fs.writeFileSync(output.path, output.contents);
  }
  process.stdout.write(`Bundled ${build.flavor.command} ${build.version} (${build.flavor.id} → ${build.flavor.baseUrl}) into ${outfile}\n`);
  return { outfile, build };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await bundle();
}
