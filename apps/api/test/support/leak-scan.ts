import { Redis } from "ioredis";
import type { IntegrationSchema } from "./database.js";
import { testRedisUrl } from "./queue.js";

/**
 * **Where a secret could have ended up, and whether it did** — the scan behind telegram-connector's
 * *Nothing leaks* scenario.
 *
 * A **place** is one piece of text an operator, a backup or an attacker with the database could read:
 * the captured logs, one column of one row, one Redis key. A **secret** is a string that must be in
 * none of them — looked for raw and in the encodings a careless line or column would give it: JSON
 * escaping, URL encoding, hex (what `row_to_json` shows of a `bytea`, so a sealed column that held the
 * plaintext is caught too), and base64 / base64url at every byte alignment, so a secret inside a longer
 * encoded blob is found as well as one encoded alone. A secret that is itself bytes (a SHA-256 digest)
 * names them, and their base64 is looked for too.
 *
 * A secret the design keeps in one place names that place — `allowedIn`, a `<table>.<column>` — so every
 * exception is written beside the secret it excuses, at the test, and nowhere wider.
 */

export interface Secret {
  /** What it is, for the failure message — never the value. */
  readonly label: string;
  readonly value: string;
  /** The bytes the value stands for, when it is an encoding of them (a hex digest). */
  readonly bytes?: Buffer;
  /** The places the design keeps it — the one column that exists to hold it. Found anywhere else, it leaked. */
  readonly allowedIn?: readonly string[];
}

export interface Place {
  /** `logs`, `<table>.<column>`, `redis <key>` — what a failure names. */
  readonly where: string;
  readonly text: string;
}

export interface Finding {
  readonly secret: string;
  readonly encoding: string;
  readonly where: string;
}

/** Shorter encodings than this would match by chance in a page of hex or base64. */
const SHORTEST = 6;

/** The value in every encoding the scan looks for, each named. */
function encodingsOf(secret: Secret): readonly { readonly encoding: string; readonly text: string }[] {
  const utf8 = Buffer.from(secret.value, "utf8");
  const found = new Map<string, string>();
  const add = (encoding: string, text: string): void => {
    if (text.length >= SHORTEST && ![...found.values()].includes(text)) found.set(encoding, text);
  };
  add("raw", secret.value);
  add("JSON-escaped", JSON.stringify(secret.value).slice(1, -1));
  add("ASCII-JSON-escaped", asciiJson(secret.value));
  add("URL-encoded", encodeURIComponent(secret.value));
  add("form-encoded", new URLSearchParams({ x: secret.value }).toString().slice(2));
  add("hex", utf8.toString("hex"));
  add("HEX", utf8.toString("hex").toUpperCase());
  for (const [name, bytes] of [["utf-8", utf8], ...(secret.bytes === undefined ? [] : [["bytes", secret.bytes] as const])] as const) {
    for (const alphabet of ["base64", "base64url"] as const) {
      for (const offset of [0, 1, 2]) add(`${alphabet} of its ${name} (offset ${offset})`, base64Core(bytes, offset, alphabet));
    }
  }
  if (secret.bytes !== undefined) add("hex of its bytes", secret.bytes.toString("hex"));
  return [...found].map(([encoding, text]) => ({ encoding, text }));
}

/** Every secret, in every encoding, in every place but the ones it is allowed in. */
export function findLeaks(places: readonly Place[], secrets: readonly Secret[]): Finding[] {
  const findings: Finding[] = [];
  for (const secret of secrets) {
    for (const { encoding, text } of encodingsOf(secret)) {
      for (const place of places) {
        if (secret.allowedIn?.includes(place.where) === true) continue;
        if (place.text.includes(text)) findings.push({ secret: secret.label, encoding, where: place.where });
      }
    }
  }
  return findings;
}

/** One line per finding, for a failure message that says what broke without quoting the secret. */
export function describeFindings(findings: readonly Finding[]): string {
  return findings.map((finding) => `${finding.secret} (${finding.encoding}) in ${finding.where}`).join("\n");
}

/**
 * **Every column of every row of every table in the schema**, one place per column per row — so an
 * allowance can name `push_endpoints.secret_sha256` and nothing wider. `row_to_json` is what renders
 * each value, which shows a `bytea` as `\x<hex>`.
 */
export async function everyRow(schema: Pick<IntegrationSchema, "name" | "query">): Promise<Place[]> {
  const { rows: tables } = await schema.query<{ table_name: string }>(
    "select table_name from information_schema.tables where table_schema = $1 and table_type = 'BASE TABLE' order by table_name",
    [schema.name],
  );
  const places: Place[] = [];
  for (const { table_name: table } of tables) {
    const { rows } = await schema.query<{ row: Record<string, unknown> }>(`select row_to_json(t) as row from "${table}" t`);
    for (const { row } of rows) {
      for (const [column, value] of Object.entries(row)) {
        if (value === null) continue;
        places.push({ where: `${table}.${column}`, text: typeof value === "string" ? value : JSON.stringify(value) });
      }
    }
  }
  return places;
}

/**
 * **Every Redis key under a prefix**, whatever its type — BullMQ's jobs (their data, a failed job's
 * reason and stack), the request budget's buckets and the read-progress keys all live under the test
 * file's queue prefix.
 */
export async function everyRedisKey(prefix: string): Promise<Place[]> {
  const redis = new Redis(testRedisUrl(), { maxRetriesPerRequest: null });
  try {
    const places: Place[] = [];
    let cursor = "0";
    do {
      const [next, keys] = await redis.scan(cursor, "MATCH", `${prefix}*`, "COUNT", 500);
      cursor = next;
      for (const key of keys) {
        const type = await redis.type(key);
        const value =
          type === "string"
            ? await redis.get(key)
            : type === "hash"
              ? await redis.hgetall(key)
              : type === "list"
                ? await redis.lrange(key, 0, -1)
                : type === "set"
                  ? await redis.smembers(key)
                  : type === "zset"
                    ? await redis.zrange(key, "0", "-1", "WITHSCORES")
                    : type === "stream"
                      ? await redis.xrange(key, "-", "+")
                      : null;
        places.push({ where: `redis ${key}`, text: `${key} ${JSON.stringify(value)}` });
      }
    } while (cursor !== "0");
    return places;
  } finally {
    redis.disconnect();
  }
}

function asciiJson(value: string): string {
  return JSON.stringify(value)
    .slice(1, -1)
    .replace(/[\u0080-\uffff]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/**
 * The part of a base64 encoding that is the same wherever the bytes sit in a longer blob, given how
 * many bytes precede them modulo three: the characters touched by the neighbours are cut off.
 */
function base64Core(bytes: Buffer, offset: number, alphabet: "base64" | "base64url"): string {
  const encoded = Buffer.concat([Buffer.alloc(offset), bytes]).toString(alphabet).replace(/=+$/, "");
  const head = offset === 0 ? 0 : Math.ceil((offset * 4) / 3);
  const tailBytes = (offset + bytes.length) % 3;
  // The last partial group's final character mixes the secret's last bits with whatever follows.
  const tail = tailBytes === 0 ? 0 : 1;
  return encoded.slice(head, encoded.length - tail);
}
