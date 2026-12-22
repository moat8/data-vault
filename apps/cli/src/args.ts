/**
 * A very small argument parser. The CLI's surface is a handful of commands and flags, and
 * a dependency-free parser keeps the single-file binary small and its behaviour obvious.
 */

export interface ParsedArgs {
  command: string | null;
  positionals: string[];
  flags: Record<string, string | boolean>;
}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] as string;

    if (token === "--") {
      positionals.push(...argv.slice(index + 1));
      break;
    }

    if (token.startsWith("--")) {
      const body = token.slice(2);
      const equals = body.indexOf("=");
      if (equals !== -1) {
        flags[body.slice(0, equals)] = body.slice(equals + 1);
        continue;
      }
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) {
        flags[body] = true;
      } else {
        flags[body] = next;
        index += 1;
      }
      continue;
    }

    if (token.startsWith("-") && token.length > 1) {
      // Short flags exist only as aliases for the few things people type often.
      const alias: Record<string, string> = { h: "help", v: "version", q: "quiet" };
      const name = alias[token.slice(1)];
      if (name) flags[name] = true;
      continue;
    }

    positionals.push(token);
  }

  return { command: positionals[0] ?? null, positionals: positionals.slice(1), flags };
}

export function flagString(flags: ParsedArgs["flags"], name: string): string | undefined {
  const value = flags[name];
  return typeof value === "string" ? value : undefined;
}

export function flagBoolean(flags: ParsedArgs["flags"], name: string): boolean {
  return flags[name] === true || flags[name] === "true";
}

export function flagNumber(flags: ParsedArgs["flags"], name: string): number | undefined {
  const value = flagString(flags, name);
  if (value === undefined) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}
