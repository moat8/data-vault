import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { HttpRequest, HttpResponse, HttpTransport } from "./modules/ingestion/transport.js";
import type { Entity } from "./modules/ingestion/entity.js";
import { RuntimeSourceSession } from "./modules/ingestion/source-session.js";
import { IBKR_SOURCE_TYPE } from "./modules/ingestion/sources/ibkr/config.js";
import { classifyIbkrError } from "./modules/ingestion/sources/ibkr/errors.js";
import { ibkrSource } from "./modules/ingestion/sources/ibkr/ibkr.js";
import { normalizeIbkrEntity } from "./modules/ingestion/sources/ibkr/normalizer.js";
import type { IbkrRaw } from "./modules/ingestion/sources/ibkr/raw.js";
import { checkIbkrQuery, parseIbkrStatement } from "./modules/ingestion/sources/ibkr/statement.js";

/**
 * **One real Activity Flex statement, read offline by the Source's own reader**.
 *
 *     pnpm build                                                   # once: tsx reads @moat8/contract's dist
 *     pnpm --filter @moat8/api ibkr-check -- <statement.xml> [<out-dir>]
 *
 * The person with the account runs the two `GET`s themselves and hands over the XML, so the Flex token never
 * leaves them. This command needs no network, no token and no database: it answers `SendRequest` and
 * `GetStatement` from the file for the newest window and "not available" (1003) for older ones, so the walk
 * stops after the file, as a read whose older windows failed does. It prints what the Query lacks and what each
 * section holds, and writes the files the read would land under `<out-dir>` (default `./ibkr-check-out`).
 *
 * Not a role and not a check of IBKR's history depth — one file is one window.
 */

const ENVELOPE = "<FlexStatementResponse><Status>Success</Status><ReferenceCode>1</ReferenceCode></FlexStatementResponse>";
const NOT_AVAILABLE = "<FlexStatementResponse><Status>Fail</Status><ErrorCode>1003</ErrorCode></FlexStatementResponse>";

/** Answers the reader from the file: the newest window (`p=…`) gets it, an older one (`fd/td`) gets 1003. */
function fileTransport(xml: string): HttpTransport {
  let newest = false;
  return {
    send: async (request: HttpRequest): Promise<HttpResponse> => {
      const url = new URL(request.url);
      if (url.pathname.endsWith("/SendRequest")) newest = url.searchParams.has("p");
      const body = url.pathname.endsWith("/SendRequest") ? (newest ? ENVELOPE : NOT_AVAILABLE) : xml;
      const bytes = new TextEncoder().encode(body);
      return { status: 200, headers: {}, body: bytes, text: () => body, json: () => JSON.parse(body) };
    },
  };
}

export async function checkIbkrStatement(file: string, outDirectory: string): Promise<number> {
  const xml = await readFile(file, "utf8");
  const statement = parseIbkrStatement(xml);
  const unfit = checkIbkrQuery(statement);

  console.log(`statement: account ${statement.accountId || "?"}, ${statement.fromDate} – ${statement.toDate}, opened ${statement.dateOpened ?? "?"}`);
  console.log(`sections present: ${[...statement.sections].join(", ") || "none"}`);
  console.log(
    `rows kept: positions ${statement.positions.length}, trades ${statement.trades.length}, cash ${statement.cash.length}, ` +
      `transfers ${statement.transfers.length}, corporate actions ${statement.corporateActions.length}, ` +
      `balances ${statement.balances.length}, NAV days ${statement.nav.length}`,
  );
  if (statement.wrongLevel.size > 0) console.log(`rows only at another level of detail: ${[...statement.wrongLevel].join(", ")}`);
  console.log(unfit.length === 0 ? "Query: fit" : `Query: NOT fit\n${unfit.map((issue) => `  - ${issue}`).join("\n")}`);

  const session = new RuntimeSourceSession({
    sourceType: IBKR_SOURCE_TYPE,
    connectionId: "offline",
    cursor: undefined,
    mode: "full",
    signal: new AbortController().signal,
    http: fileTransport(xml),
  });
  const entities: Entity<IbkrRaw>[] = [];
  try {
    const context = { config: { queryId: "offline" }, connectionId: "offline", cursor: undefined, mode: "full" as const, pathName: "Interactive Brokers", providerAccountId: statement.accountId };
    for await (const entity of ibkrSource.extractor.enumerate!(session, context)) entities.push(entity);
  } catch (error) {
    console.log(`the read failed: ${error instanceof Error ? error.name : String(error)} → ${classifyIbkrError(error).kind}`);
    return 1;
  }

  // The walk ends at the file by design (older windows answer 1003); anything else said here is worth reading.
  const reasons = session.incompleteReasons.filter((reason) => !reason.includes("IBKR 1003"));
  if (reasons.length > 0) console.log(`the read marked itself incomplete:\n${reasons.map((reason) => `  - ${reason}`).join("\n")}`);

  for (const entity of entities) {
    for (const vaultFile of normalizeIbkrEntity(entity)) {
      if (vaultFile.content === undefined) continue;
      const target = join(outDirectory, ...vaultFile.segments);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, vaultFile.content);
      console.log(`wrote ${target}`);
    }
  }
  return unfit.length === 0 && reasons.length === 0 ? 0 : 1;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [file, out = "ibkr-check-out"] = process.argv.slice(2).filter((argument) => argument !== "--");
  if (file === undefined) {
    console.error("usage: pnpm --filter @moat8/api ibkr-check -- <statement.xml> [<out-dir>]");
    process.exit(2);
  }
  process.exit(await checkIbkrStatement(file, out));
}
