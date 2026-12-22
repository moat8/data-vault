import type { OutlookAddress } from "./wire.js";

/** **What both Outlook files render the same way**. No clock, no locale. */

/** Plain code-unit order, never `localeCompare`. */
export const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Quoted as a JSON string, which is a YAML double-quoted scalar: one escape set, nothing of ours. */
export const quoted = (value: string): string => JSON.stringify(value);

/** A value printed on a line of its own: a line break in it cannot start a header or a fact line. */
export const oneLine = (value: string): string => value.replace(/[\r\n]+/g, " ");

/** `name <address>`, or whichever of the two is not blank; always on one line. */
export function printedAddress({ name, address }: OutlookAddress): string {
  if (name === "" || name === address) return oneLine(address);
  return oneLine(address === "" ? name : `${name} <${address}>`);
}

/** The fence is one backtick longer than the longest run inside, so the body cannot close it early. */
export function fenced(content: string, info: string): string {
  // A running maximum, never a spread: 200 000 runs as arguments overflow the stack.
  const longest = [...content.matchAll(/`+/g)].reduce((max, run) => Math.max(max, run[0].length), 0);
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}${info}\n${content}\n${fence}`;
}
