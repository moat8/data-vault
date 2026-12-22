/// <reference types="vite/client" />

/**
 * Vite's ambient types: `*.module.css` imports resolve to a `Record<string, string>`, `*.css` side
 * effect imports type-check, and `import.meta.env` exists.
 *
 * A triple-slash reference rather than a `types` entry in `tsconfig.json`, because `types: []` is
 * load-bearing there — it is what keeps `@types/node` out of a browser project's global type space
 * (`fs` and `process` should not be nameable from a dashboard). A `types: ["vite/client"]` would
 * work today and would be the line somebody appends `"node"` to.
 */
