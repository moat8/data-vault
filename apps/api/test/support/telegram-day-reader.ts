/**
 * **A reference reader of Telegram day files**.
 *
 * It reads a day file by the grammar the bot's README teaches an agent, and by nothing else — so a
 * test that recovers every stored message through it is what proves the README true:
 *
 * - the front matter, then `# <heading>`;
 * - an **entry** is a `## <HH:MM:SSZ>  <sender>` line, then header lines (`msg:`, `reply:`,
 *   `forwarded:`, `edited:`) up to the first blank line, then its body;
 * - an **event** is a line that starts with a time and has no `##`;
 * - a `---` line outside a code fence is a separator; a fence is CommonMark's (three or more backticks
 *   whose info string holds none, or three or more tildes), closed by a like fence at least as long.
 *
 * A body line an author typed that would read as any of these was escaped by the renderer, so this
 * reader never has to guess; when it meets a line it cannot place, it throws.
 */

export interface ReadMessage {
  readonly kind: "message";
  readonly time: string;
  readonly sender: string;
  /** Header lines by name, in the order they came. */
  readonly header: readonly (readonly [string, string])[];
  readonly body: string;
}

export interface ReadEvent {
  readonly kind: "event";
  readonly time: string;
  readonly text: string;
}

export type ReadEntry = ReadMessage | ReadEvent;

export interface ReadDay {
  readonly frontMatter: Readonly<Record<string, string>>;
  readonly heading: string;
  readonly entries: readonly ReadEntry[];
  /** How many `---` separators the body held outside fences. */
  readonly separators: number;
  /** Every body line outside a fence, with the entry it belongs to. */
  readonly bodyLines: readonly string[];
}

const HEADING = /^## (\d{2}:\d{2}:\d{2}Z) {2}(\S.*)$/;
const EVENT = /^(\d{2}:\d{2}:\d{2}Z) {2}(\S.*)$/;
const HEADER = /^(msg|reply|forwarded|edited): (.+)$/;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;

export function readTelegramDay(file: string): ReadDay {
  if (!file.endsWith("\n")) throw new Error("a day file ends with a newline");
  const lines = file.slice(0, -1).split("\n");
  if (lines[0] !== "---") throw new Error("a day file opens with its front matter");
  const close = lines.indexOf("---", 1);
  const frontMatter: Record<string, string> = {};
  for (const line of lines.slice(1, close)) {
    const [key, ...value] = line.split(": ");
    frontMatter[key ?? ""] = value.join(": ");
  }
  if (lines[close + 1] !== "" || !lines[close + 2]?.startsWith("# ") || lines[close + 3] !== "") {
    throw new Error("the front matter is followed by a blank line, `# <heading>` and a blank line");
  }
  const heading = (lines[close + 2] as string).slice(2);

  const entries: ReadEntry[] = [];
  const bodyLines: string[] = [];
  let separators = 0;
  let message: { time: string; sender: string; header: [string, string][]; body: string[]; inHeader: boolean } | undefined;
  let fence: string | undefined;

  const finish = (): void => {
    if (message === undefined) return;
    const body = message.body.join("\n").replace(/^\n+|\n+$/g, "");
    entries.push({ kind: "message", time: message.time, sender: message.sender, header: message.header, body });
    message = undefined;
  };

  for (const line of lines.slice(close + 4)) {
    if (message?.inHeader) {
      if (line === "") {
        message.inHeader = false;
        continue;
      }
      const header = HEADER.exec(line);
      if (!header) throw new Error(`not a header line: ${JSON.stringify(line)}`);
      message.header.push([header[1] as string, header[2] as string]);
      continue;
    }
    if (fence !== undefined) {
      message?.body.push(line);
      const closing = new RegExp(`^ {0,3}${fence[0] === "`" ? "`" : "~"}{${fence.length},}[ \\t]*$`);
      if (closing.test(line)) fence = undefined;
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      finish();
      message = { time: heading[1] as string, sender: heading[2] as string, header: [], body: [], inHeader: true };
      continue;
    }
    const event = EVENT.exec(line);
    if (event) {
      finish();
      entries.push({ kind: "event", time: event[1] as string, text: event[2] as string });
      continue;
    }
    if (line === "---") {
      if (message === undefined) throw new Error("a separator with no entry before it");
      finish();
      separators += 1;
      continue;
    }
    if (line === "") {
      message?.body.push(line);
      continue;
    }
    if (message === undefined) throw new Error(`a line outside any entry: ${JSON.stringify(line)}`);
    const open = FENCE_OPEN.exec(line);
    if (open && !(open[1]?.startsWith("`") && open[2]?.includes("`"))) fence = open[1];
    message.body.push(line);
    bodyLines.push(line);
  }
  finish();
  return { frontMatter, heading, entries, separators, bodyLines };
}

/**
 * **The bracket lines this copy writes**  — a media line, a gap's placeholder, or a rendered link (told apart by `](`).
 * Anything else starting with `[` would be an author's line that escaped the escaping.
 */
const OURS: readonly RegExp[] = [
  /^\[(photo|live photo|animation|video|video note|audio|voice message|story|paid media|document|sticker)\]$/,
  /^\[(document: .+|sticker .+|dice .+ -?\d+|venue: .+|location: .+|live location: .+)\]$/,
  /^\[contact: .* — phone number not copied\]$/,
  /^\[(poll|quiz)\] /,
  /^\[unsupported message: .+\]$/,
  /^\[not rendered: .+\]$/,
  /^\[formatting not applied\]$/,
  /^\[.*\]\(/,
];

export function isOurBracketLine(line: string): boolean {
  return OURS.some((pattern) => pattern.test(line));
}
