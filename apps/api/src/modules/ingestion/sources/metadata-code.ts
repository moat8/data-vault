/** Provider names are data; a longer inline-code fence contains every literal backtick run. */
export function metadataCode(value: string): string {
  const safe = value.replace(/[\u0000-\u001f\u007f]/g, (char) =>
    char === "\u007f" ? "\\u007f" : JSON.stringify(char).slice(1, -1));
  let delimiter = 1;
  for (const match of safe.matchAll(/`+/g)) delimiter = Math.max(delimiter, match[0].length + 1);
  const fence = "`".repeat(delimiter);
  return `${fence} ${safe} ${fence}`;
}
