import { Logger } from "@nestjs/common";
import type { CensusEntry, ExtractorContext } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";

const logger = new Logger("GraphRecheck");

const STORED_PAGE = 1_024;
/** ponytail: 1000 by-id asks per pass — a folder deselected with N mails goes in ⌈N/1000⌉ passes, and if the first 1000 by id are alive
 * but the listing keeps skipping them (or `ask` answers "keep"), the queue behind them waits (their files stay); lever: `$batch` of 20, or a higher cap. */
export const RECHECK_PER_PASS = 1_000;
/** A version no real one equals (a mail's and a single event's has a `|`, a series' is 64 hex), so the diff asks the object itself. */
export const RECHECK_UNASKED_VERSION = "unasked";

type StoredFilePage = NonNullable<ExtractorContext<unknown>["storedFilePage"]>;

/** Every stored file of one kind, page by page. */
export async function* storedFiles(storedFilePage: StoredFilePage, kind: string): AsyncGenerator<Awaited<ReturnType<StoredFilePage>>["files"][number], void> {
  for (let after: string | undefined; ; ) {
    const page = await storedFilePage({ kinds: [kind], limit: STORED_PAGE, ...(after === undefined ? {} : { after }) });
    yield* page.files;
    if (page.next === undefined) return;
    after = page.next;
  }
}

/**
 * **Every stored object is asked about by id before it can leave**.
 * Returns the live entries **and** the unasked ones with their stored version; an `ask` that answers `"keep"`
 * could not decide, and its row is returned as unasked. The pass is not marked incomplete by the cap.
 */
export async function recheckStored(input: {
  readonly session: SourceSession;
  readonly storedFilePage: StoredFilePage;
  readonly kind: string;
  readonly named: ReadonlySet<string>;
  readonly outside?: (sourceObjectId: string) => boolean;
  readonly ask: (sourceObjectId: string) => Promise<CensusEntry | "keep" | undefined>;
}): Promise<readonly CensusEntry[]> {
  const { session, storedFilePage, kind, named, outside, ask } = input;
  const absent = new Map<string, string | null>();
  for await (const file of storedFiles(storedFilePage, kind)) {
    if (!named.has(file.sourceObjectId) && outside?.(file.sourceObjectId) !== true) absent.set(file.sourceObjectId, file.sourceVersion);
  }

  const ids = [...absent.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const out: CensusEntry[] = [];
  const kept = (sourceObjectId: string): CensusEntry => ({ sourceObjectId, kind, version: absent.get(sourceObjectId) ?? RECHECK_UNASKED_VERSION });
  for (const sourceObjectId of ids.slice(0, RECHECK_PER_PASS)) {
    const answer = await ask(sourceObjectId);
    if (answer === "keep") out.push(kept(sourceObjectId));
    else if (answer !== undefined) out.push(answer);
  }
  const waiting = ids.slice(RECHECK_PER_PASS);
  for (const sourceObjectId of waiting) out.push(kept(sourceObjectId));
  if (waiting.length > 0) {
    logger.log(`connection ${session.connectionId}: ${RECHECK_PER_PASS} stored objects asked by id, ${waiting.length} wait for the next pass`);
  }
  return out;
}
