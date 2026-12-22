import type { DatabaseTlsModeWire } from "@moat8/contract";

/**
 * **A connection string, split into the database form's fields — in the browser only**.
 *
 * The string is never sent: the server takes the fields, and a connection string is never handed to
 * `pg`. What the box reads it fills in and empties itself; what it cannot read with certainty it
 * refuses whole (*"Moat8 can't read this string. Fill in the fields."*) rather than connecting to
 * something half-parsed.
 *
 * - **The URI form** — `postgres:` or `postgresql:`, a leading `jdbc:` stripped. WHATWG `URL`
 *   mis-splits a userinfo silently, so it is split here: the userinfo ends at the **last** `@` and
 *   splits at its first `:`, so a raw `@: / ? #` in a password survives. Each part is
 *   percent-decoded; a broken escape is unreadable. IPv6 brackets are stripped. When that last `@`
 *   could as well sit in the query (`?application_name=me@work`), the string is unreadable.
 * - **The `key=value` form** (libpq; RDS, Cloud SQL and Azure publish no URI): `host`, `port`,
 *   `dbname`, `user`, `password`, `sslmode`; single-quoted values with `\'` and `\\`.
 * - **`sslmode`**, the last one winning as in libpq: `verify-full` and `verify-ca` kept, `disable`
 *   read as *No TLS*; `require`, `prefer` and `allow` leave the default, so a server that does not
 *   verify is named by the probe and the person chooses *Encrypt only* knowingly.
 * - **Unreadable**: several hosts or a comma in the host, an empty host, a host starting with `/` or
 *   `%2F` (a Unix socket), any of `host`, `hostaddr`, `port`, `dbname`, `user`, `password` in a URI's
 *   query, tabs or newlines inside the paste, a port that is not a number.
 * - **A placeholder** — a value in `[…]`, as Supabase's `[YOUR-PASSWORD]`, or in `{…}`, as Azure's
 *   `{your_password}` — is left empty for the person to fill in. Every other parameter is ignored,
 *   and `ignoredOthers` says so (*"Other settings in the string are ignored."*).
 */
export type ReadConnectionString =
  | {
      readonly kind: "read";
      readonly fields: DatabaseFields;
      /** The TLS mode `sslmode` names, or `undefined` to keep the form's default. */
      readonly tlsMode: DatabaseTlsModeWire | undefined;
      readonly ignoredOthers: boolean;
    }
  | { readonly kind: "unreadable" };

/** What the string names; a field it does not name, or names as a placeholder, is absent. */
export interface DatabaseFields {
  readonly host?: string;
  readonly port?: number;
  readonly database?: string;
  readonly user?: string;
  readonly password?: string;
}

const UNREADABLE: ReadConnectionString = { kind: "unreadable" };

/** The parameters a URI's query may not carry: each would contradict, or replace, the URI itself. */
const ROUTE_PARAMETERS: ReadonlySet<string> = new Set(["host", "hostaddr", "port", "dbname", "user", "password"]);

const URI_SCHEME = /^(?:jdbc:)?postgres(?:ql)?:\/\//i;

export function readConnectionString(pasted: string): ReadConnectionString {
  const text = pasted.trim();
  if (text === "" || /[\t\r\n]/.test(text)) return UNREADABLE;
  try {
    if (URI_SCHEME.test(text)) return readUri(text.replace(URI_SCHEME, ""));
    if (text.includes("=")) return readKeyValues(text);
    return UNREADABLE;
  } catch {
    // A broken percent-escape, and anything else this cannot be sure of.
    return UNREADABLE;
  }
}

/** Thrown inside, so every refusal is one `return UNREADABLE` at the top. */
class Unreadable extends Error {}

/** `host`, `host:port`, `[ipv6]` or `[ipv6]:port` — what may sit between an `@` and the first `/ ? #`. */
const HOST_PORT = /^(?:\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9._%-]+)(?::\d{1,5})?$/;

/**
 * **The `@` that ends the userinfo** — the last one — unless an earlier split reads as a whole URI
 * whose query or fragment holds that last `@` (`…/shop?application_name=me@work`). Then which `@` is
 * the password's cannot be told, and the string is refused rather than read into the wrong fields.
 */
function userinfoEnd(rest: string): number {
  const at = rest.lastIndexOf("@");
  if (at === -1) return -1;
  for (let before = -1; before < at; before = rest.indexOf("@", before + 1)) {
    const after = rest.slice(before + 1, at);
    const hostEnd = firstIndexOf(after, ["/", "?", "#"]);
    if (!HOST_PORT.test(after.slice(0, hostEnd))) continue;
    const tail = after.slice(hostEnd);
    if (tail.includes("?") || tail.includes("#")) throw new Unreadable();
  }
  return at;
}

function readUri(rest: string): ReadConnectionString {
  const at = userinfoEnd(rest);
  const userinfo = at === -1 ? undefined : rest.slice(0, at);
  const afterUserinfo = at === -1 ? rest : rest.slice(at + 1);

  const hostEnd = firstIndexOf(afterUserinfo, ["/", "?", "#"]);
  const hostPort = afterUserinfo.slice(0, hostEnd);
  const afterHost = afterUserinfo.slice(hostEnd);
  const fragmentAt = afterHost.indexOf("#");
  const pathAndQuery = fragmentAt === -1 ? afterHost : afterHost.slice(0, fragmentAt);
  const queryAt = pathAndQuery.indexOf("?");
  const path = queryAt === -1 ? pathAndQuery : pathAndQuery.slice(0, queryAt);
  const query = queryAt === -1 ? "" : pathAndQuery.slice(queryAt + 1);

  const fields: Mutable<DatabaseFields> = {};
  const { host, port } = splitHostPort(hostPort);
  setHost(fields, decode(host));
  if (port !== undefined) fields.port = portOf(decode(port));

  if (userinfo !== undefined) {
    const colon = userinfo.indexOf(":");
    set(fields, "user", decode(colon === -1 ? userinfo : userinfo.slice(0, colon)));
    if (colon !== -1) set(fields, "password", decode(userinfo.slice(colon + 1)));
  }
  if (path.length > 1) set(fields, "database", decode(path.slice(1)));

  let tlsMode: DatabaseTlsModeWire | undefined;
  let ignoredOthers = fragmentAt !== -1;
  for (const pair of query.split("&")) {
    if (pair === "") continue;
    const equals = pair.indexOf("=");
    const key = decode(equals === -1 ? pair : pair.slice(0, equals));
    const value = decode(equals === -1 ? "" : pair.slice(equals + 1));
    if (ROUTE_PARAMETERS.has(key)) throw new Unreadable();
    if (key === "sslmode") tlsMode = tlsModeOf(value, tlsMode);
    else ignoredOthers = true;
  }
  return { kind: "read", fields, tlsMode, ignoredOthers };
}

function readKeyValues(text: string): ReadConnectionString {
  const fields: Mutable<DatabaseFields> = {};
  let tlsMode: DatabaseTlsModeWire | undefined;
  let ignoredOthers = false;
  let hasHost = false;

  for (const [key, value] of keyValuePairs(text)) {
    switch (key) {
      case "host":
        hasHost = true;
        delete fields.host;
        setHost(fields, value);
        break;
      case "port":
        fields.port = portOf(value);
        break;
      case "dbname":
        delete fields.database;
        set(fields, "database", value);
        break;
      case "user":
        delete fields.user;
        set(fields, "user", value);
        break;
      case "password":
        delete fields.password;
        set(fields, "password", value);
        break;
      case "sslmode":
        tlsMode = tlsModeOf(value, tlsMode);
        break;
      default:
        ignoredOthers = true;
    }
  }
  if (!hasHost) throw new Unreadable();
  return { kind: "read", fields, tlsMode, ignoredOthers };
}

/** libpq's grammar: `key = value` pairs separated by whitespace; a value quoted or bare, `\` escaping. */
function* keyValuePairs(text: string): Generator<[string, string]> {
  let at = 0;
  const skipSpaces = () => {
    while (at < text.length && text[at] === " ") at += 1;
  };
  while (true) {
    skipSpaces();
    if (at >= text.length) return;
    const keyStart = at;
    while (at < text.length && /[A-Za-z0-9_]/.test(text[at] as string)) at += 1;
    const key = text.slice(keyStart, at);
    skipSpaces();
    if (key === "" || text[at] !== "=") throw new Unreadable();
    at += 1;
    skipSpaces();
    let value = "";
    if (text[at] === "'") {
      at += 1;
      let closed = false;
      while (at < text.length) {
        const character = text[at] as string;
        if (character === "\\" && at + 1 < text.length) {
          value += text[at + 1];
          at += 2;
        } else if (character === "'") {
          at += 1;
          closed = true;
          break;
        } else {
          value += character;
          at += 1;
        }
      }
      if (!closed) throw new Unreadable();
    } else {
      while (at < text.length && text[at] !== " ") {
        const character = text[at] as string;
        if (character === "\\" && at + 1 < text.length) {
          value += text[at + 1];
          at += 2;
        } else {
          value += character;
          at += 1;
        }
      }
    }
    yield [key, value];
  }
}

function splitHostPort(hostPort: string): { host: string; port: string | undefined } {
  if (hostPort.startsWith("[")) {
    const close = hostPort.indexOf("]");
    if (close === -1) throw new Unreadable();
    const after = hostPort.slice(close + 1);
    if (after !== "" && !after.startsWith(":")) throw new Unreadable();
    return { host: hostPort.slice(0, close + 1), port: after === "" ? undefined : after.slice(1) };
  }
  const colon = hostPort.lastIndexOf(":");
  return colon === -1 ? { host: hostPort, port: undefined } : { host: hostPort.slice(0, colon), port: hostPort.slice(colon + 1) };
}

/** A host as the form takes it: never several, never a socket path, IPv6 without its brackets. */
function setHost(fields: Mutable<DatabaseFields>, host: string): void {
  if (host === "" || host.includes(",") || host.startsWith("/") || /^%2f/i.test(host)) throw new Unreadable();
  const ipv6 = /^\[([0-9A-Fa-f:.]+)\]$/.exec(host);
  if (ipv6) {
    fields.host = ipv6[1] as string;
    return;
  }
  set(fields, "host", host);
}

function portOf(text: string): number {
  if (!/^\d{1,5}$/.test(text)) throw new Unreadable();
  return Number(text);
}

function tlsModeOf(sslmode: string, current: DatabaseTlsModeWire | undefined): DatabaseTlsModeWire | undefined {
  switch (sslmode) {
    case "verify-full":
      return "verify-full";
    case "verify-ca":
      return "verify-ca";
    case "disable":
      return "off";
    // `require`, `prefer`, `allow`: the form's default stays; the last sslmode still wins.
    case "require":
    case "prefer":
    case "allow":
      return undefined;
    default:
      return current;
  }
}

/** A documentation placeholder — `[…]` or `{…}` — is left empty rather than typed into the field. */
function set(fields: Mutable<DatabaseFields>, key: "host" | "database" | "user" | "password", value: string): void {
  if (value === "" || /^\[.*\]$/.test(value) || /^\{.*\}$/.test(value)) return;
  fields[key] = value;
}

function decode(part: string): string {
  return decodeURIComponent(part);
}

function firstIndexOf(text: string, needles: readonly string[]): number {
  const found = needles.map((needle) => text.indexOf(needle)).filter((index) => index !== -1);
  return found.length === 0 ? text.length : Math.min(...found);
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
