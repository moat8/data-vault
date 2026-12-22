/**
 * ⚠ **A name clipped for a path: the budget is in bytes and the clip is at a space boundary** —
 * shared by the Sources that put a person's words in a directory or a leaf.
 *
 * Two cuts in one function because they are one rule: a UTF-8-safe byte cut first, so no half
 * character can reach a filename, then back off to the last space, so the name ends on a word. A
 * first word longer than the whole budget keeps the byte cut — ugly and addressable beats a name that
 * is only a hash.
 *
 * Bytes and not characters, because the Exporter's segment ceiling is a byte ceiling and a name in
 * Cyrillic or CJK would otherwise cost two or three times what it measures. It does not sanitise:
 * the Exporter is the one place that decides how a name looks on disk.
 */
export function clipAtSpace(text: string, budget: number): string {
  if (Buffer.byteLength(text, "utf8") <= budget) return text;

  let kept = "";
  let bytes = 0;
  for (const codePoint of text) {
    const width = Buffer.byteLength(codePoint, "utf8");
    if (bytes + width > budget) break;
    kept += codePoint;
    bytes += width;
  }

  const lastSpace = kept.lastIndexOf(" ");
  return (lastSpace > 0 ? kept.slice(0, lastSpace) : kept).trimEnd();
}
