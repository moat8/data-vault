/**
 * Joins class names, dropping anything absent.
 *
 * It exists because of `noUncheckedIndexedAccess` (inherited from `tsconfig.base.json`): a CSS
 * Module's export is an index signature, so `styles.button` is `string | undefined` and a template
 * literal would happily paste the word `undefined` into a `class` attribute. Rejected: a `!` on
 * every class reference, which silences the one check that catches a renamed selector.
 */
export function cx(...values: ReadonlyArray<string | false | null | undefined>): string {
  return values.filter((value): value is string => typeof value === "string" && value.length > 0).join(" ");
}
