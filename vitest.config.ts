import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const resolve = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));

const alias = {
  "@moat8/contract": resolve("./packages/contract/src/index.ts"),
  "@moat8/client-core": resolve("./packages/client-core/src/index.ts"),
};

// Tests run against package *sources*, so `pnpm test` never needs a build first.
//
// Two vitest projects:
// - `unit`: everything that ran before this file grew projects — no infrastructure, same globs
//   as the old single-project config minus `apps/api/test/integration/**`. The 419 tests that
//   passed before this ticket still run here, unchanged.
// - `integration`: `apps/api/test/integration/**` only. Needs `docker-compose.dev.yml`'s stack;
//   `apps/api/test/support/global-setup.ts` handles the loud-skip-without-DATABASE_URL behavior,
//   and `describeIntegration` (`apps/api/test/support/describe-integration.ts`) is what every
//   file in this project wraps its suite in.
//
// **`apps/web` joins `unit`; it does not get a third project**. A browser app
// needs a DOM for some of its tests and `environment: "node"` is right for every other test in this
// repo, so the DOM is opted into **per file** with a `// @vitest-environment jsdom` docblock pragma
// rather than by a second project. The pragma is cheaper in every way that matters: the project
// list stays two, `pnpm vitest run --project unit` still means "everything that is not
// infrastructure", and a test that needs a DOM says so at the top of itself instead of by living in
// a directory somebody has to know about. The cost is one line per DOM test, paid where it is read.
//
// The `.tsx` extension is included for the same reason and no other: a component test is `.tsx`
// because it renders JSX. Vite compiles it with `apps/web/tsconfig.json`'s `jsx: "react-jsx"`, so
// no plugin and no second transform pipeline is involved.
//
// **`apps/web/test/browser/**` is the browser suite and belongs to neither project**. It is Playwright's — a third project, run after `integration` on the same service
// containers, by `pnpm --filter @moat8/web test:browser`. Nothing excludes it here and nothing
// needs to: those files are `*.spec.ts`, and the globs below only ever say `*.test.ts`. That one
// letter is the whole of the separation between the two runners, which is why it is written down.
export default defineConfig({
  resolve: { alias },
  test: {
    projects: [
      {
        resolve: { alias },
        test: {
          name: "unit",
          include: ["packages/*/test/**/*.test.ts", "apps/*/test/**/*.test.ts", "apps/*/test/**/*.test.tsx"],
          exclude: ["apps/api/test/integration/**"],
          environment: "node",
          // The engine's own timers are injected, so anything slow here is a real hang.
          testTimeout: 20_000,
        },
      },
      {
        resolve: { alias },
        test: {
          name: "integration",
          include: ["apps/api/test/integration/**/*.test.ts"],
          environment: "node",
          testTimeout: 20_000,
          globalSetup: ["./apps/api/test/support/global-setup.ts"],
        },
      },
    ],
  },
});
