/**
 * One top-level block of the generated router config, from the line that opens it to the `}` that
 * closes it at the same depth — so an assertion about one block cannot pass on another block's
 * text. Every block `productionRouterConfig` writes is one tab deep, so its closing brace is the
 * first `\n\t}\n` after the opener. `""` when the opener is not there.
 *
 * `opener` is the block's first line without its indent: `handle @app {`, `@cli_install {`.
 */
export function blockOf(config: string, opener: string): string {
  const start = config.indexOf(`\t${opener}`);
  if (start === -1) return "";
  const close = "\n\t}\n";
  return config.slice(start, config.indexOf(close, start) + close.length);
}
