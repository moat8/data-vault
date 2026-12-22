/**
 * Every string reachable from a value by ordinary property access — which is exactly what plugin
 * code can do to a `catch` binding, and exactly what a structured logger serialising an error does.
 *
 * Property *names* are collected as well as values, because `headers.authorization` present at all
 * is the finding; and `Uint8Array`s are decoded, because a response body is one. `stack` is skipped:
 * it carries this repository's file paths and nothing a provider sent. A closure's captured variables
 * are not reachable this way, and that is the point of the closures it is run over.
 */
export function everyStringReachableFrom(root: unknown): string[] {
  const found: string[] = [];
  const seen = new Set<object>();

  const visit = (value: unknown, depth: number): void => {
    if (depth > 8) return;
    if (typeof value === "string") {
      found.push(value);
      return;
    }
    if (value === null || (typeof value !== "object" && typeof value !== "function")) return;
    if (seen.has(value)) return;
    seen.add(value);
    if (value instanceof Uint8Array) {
      found.push(Buffer.from(value).toString("utf8"));
      return;
    }
    for (const key of Object.getOwnPropertyNames(value)) {
      if (key === "stack") continue;
      found.push(key);
      let member: unknown;
      try {
        member = (value as Record<string, unknown>)[key];
      } catch {
        continue;
      }
      visit(member, depth + 1);
    }
  };

  visit(root, 0);
  return found;
}
