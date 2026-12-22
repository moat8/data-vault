/**
 * Readers for Prometheus exposition text, for asserting on what a scrape would see rather than on
 * a mocked counter: `sample` finds one series, `samples` every series of one metric.
 */

/** The value of `name{labels…}` (any label order, extra labels allowed), or undefined when absent. */
export function sample(text: string, name: string, labels: Record<string, string> = {}): number | undefined {
  const wanted = Object.entries(labels).map(([key, value]) => `${key}="${value}"`);
  for (const line of text.split("\n")) {
    if (!line.startsWith(`${name}{`) && !line.startsWith(`${name} `)) continue;
    if (wanted.every((pair) => line.includes(pair))) return Number(line.split(" ").at(-1));
  }
  return undefined;
}

/** Every sample of `name`, keyed by its label text — `{outcome="served"}` — so "exactly one" is one `toEqual`. */
export function samples(text: string, name: string): Record<string, number> {
  const found: Record<string, number> = {};
  for (const line of text.split("\n")) {
    if (!line.startsWith(`${name}{`)) continue;
    const labels = line.slice(name.length, line.lastIndexOf(" "));
    found[labels] = Number(line.split(" ").at(-1));
  }
  return found;
}
