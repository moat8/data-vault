/**
 * **A markdown table cell, with the two characters that would end it escaped** — shared by the
 * Sources whose README draws a table of names.
 *
 * A pipe would end the cell and a newline the row. Slack's naming rules permit neither in a channel
 * name, so there it is defence against the provider; a Telegram group title permits both.
 */
export function tableCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}
