import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { createServer, connect as connectSocket } from "node:net";
import { checkServerIdentity } from "node:tls";
import pg from "pg";
import type { SourceCredential } from "../src/modules/connections/source-credential.js";
import { sourceCredentialForTest } from "../src/modules/connections/source-credential.testing.js";
import type { AuthKind } from "../src/modules/ingestion/auth-kind.js";
import { authorizerFor } from "../src/modules/ingestion/credential-authorizer.js";
import { SqlFailure, failureFields, firstSpecificFact, readFact, type SqlStage } from "../src/modules/ingestion/sql-failure.js";
import { RuntimeSourceSession } from "../src/modules/ingestion/source-session.js";
import { classifyTelegramError } from "../src/modules/ingestion/sources/telegram/errors.js";
import { BotApiError, callBotApi } from "../src/modules/ingestion/sources/telegram/telegram-api.js";
import { type Authorizer, FetchHttpTransport, HttpResponseError } from "../src/modules/ingestion/transport.js";
import { everyStringReachableFrom } from "./support/reachable-strings.js";

/**
 * **An Extractor cannot obtain a credential** — L4's exit criterion 3, proved by *walking the type
 * graph* rather than by asserting about the four members somebody remembered to check.
 *
 * The compiler half is `src/modules/ingestion/source-runtime-type-invariants.ts`, where
 * `session.credential` and friends are `@ts-expect-error`s that `pnpm typecheck` compiles. That
 * half proves the members named there do not exist. It cannot prove anything about a member added
 * next month by someone who did not read the file — and *that* is the property this ticket claims.
 *
 * So this test starts at the types an Extractor is handed — every parameter of
 * `Extractor.enumerate` and `AddressableExtractor.fetchObject` — and walks **everything reachable
 * from them**: property types, method parameters, method return types, union members and type
 * arguments. It fails if the walk reaches:
 *
 * - a type declared under `src/` whose name is credential-bearing (`SourceCredential`,
 *   `CredentialStore`, `SourceSecretDocument`, anything matching the pattern below), or
 * - a **property or method** whose name is credential-bearing (`credential`, `secret`,
 *   `accessToken`, `refreshToken`, `apiKey`, `password`, `dsn`).
 *
 * ## Two things it deliberately does not do
 *
 * It stops at declarations outside `src/` — `AbortSignal`, `Promise`, `Uint8Array` and the rest of
 * the standard library are not ours and cannot be made credential-bearing by us. It still follows
 * their type arguments, so `Promise<SomethingOfOurs>` is walked.
 *
 * And it says nothing about `as unknown as SourceCredential`, or about a plugin module that imports
 * `CredentialStore` directly. Neither is preventable by a type, and the honest claim — the one
 * `platform/db/scope/vault-scope.ts` also makes about a forged `VaultScope` — is *no accident and
 * no oversight*, never *no forgery*. What the walk buys is that the accident is impossible: there
 * is no path from the value an Extractor is given to a value that carries a secret.
 *
 * ## ⚠ The hole the walk could not see, because it only walks what is *returned*
 *
 * A **thrown** value is not in the graph of returned types, and plugin code is handed one twice —
 * through `SourcePlugin.errorClassifier`, and inside Drive's own `selection.ts`. `HttpResponseError`
 * carried the *signed* request on a public `readonly` field, so `error.request.headers.authorization`
 * was `"Bearer ya29.…"`, one property access from a classifier whose `reason` string was then persisted to
 * `vaults.last_refresh_error` (no longer written) and whose `log-redaction.ts` masks no bare `Bearer`. Nothing logged
 * the object, so nothing leaked; the *exit* existed, which is the thing this file is about.
 *
 * The second `describe` below is the half that reaches through a throw. It is a runtime test rather
 * than a compiler one for the reason the hole existed at all: what matters is the **object**, not
 * its type, and `AttributedRequest` narrowing the field would still have left the headers on it if
 * `HttpResponseError`'s constructor had stored what it was handed instead of copying two fields out.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = resolve(HERE, "../src");
const PLUGIN_FILE = resolve(SRC, "modules/ingestion/source-plugin.ts");
const OPERATION_FILE = resolve(SRC, "modules/ingestion/source-operation.ts");
const CREDENTIAL_FILE = resolve(SRC, "modules/connections/source-credential.ts");
const RENEWAL_FILE = resolve(SRC, "modules/ingestion/credential-renewal.ts");
const AUTHORIZER_FILE = resolve(SRC, "modules/ingestion/credential-authorizer.ts");
const SQL_ADAPTER_FILE = resolve(SRC, "modules/ingestion/sql-adapter.ts");
const TUNNEL_FILE = resolve(SRC, "modules/ingestion/tunnel-opener.ts");
const SSH_TUNNEL_FILE = resolve(SRC, "modules/ingestion/ssh-tunnel.ts");
const TSCONFIG = resolve(HERE, "../tsconfig.json");

// `privatekey` and `connectionparameters` since the SQL seam: the
// Vault's SSH key, and the field on which `pg.Client` keeps the password.
const FORBIDDEN = /credential|secret|accesstoken|refreshtoken|apikey|password|\bdsn\b|bearer|privatekey|connectionparameters/i;

const TIMEOUT_MS = 120_000;

function createProgram(): ts.Program {
  const configFile = ts.readConfigFile(TSCONFIG, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, dirname(TSCONFIG));
  return ts.createProgram([PLUGIN_FILE, OPERATION_FILE, CREDENTIAL_FILE, RENEWAL_FILE, AUTHORIZER_FILE, SQL_ADAPTER_FILE, TUNNEL_FILE, SSH_TUNNEL_FILE], {
    ...parsed.options,
    noEmit: true,
    composite: false,
    declaration: false,
    incremental: false,
    tsBuildInfoFile: undefined,
  });
}

/** Where a symbol is declared, relative to `src/`, or `undefined` for anything outside it. */
function declaredInSrc(symbol: ts.Symbol | undefined): string | undefined {
  const fileName = symbol?.declarations?.[0]?.getSourceFile().fileName;
  if (!fileName) return undefined;
  const resolved = resolve(fileName);
  return resolved.startsWith(SRC) ? relative(SRC, resolved).replaceAll("\\", "/") : undefined;
}

interface WalkResult {
  /** Every credential-bearing type or member the walk reached, with the path that led to it. */
  readonly findings: string[];
  /** How many distinct types were visited. A walk that visited two proves nothing. */
  readonly visited: number;
}

function walk(
  checker: ts.TypeChecker,
  roots: readonly { type: ts.Type; label: string }[],
  forbidden: RegExp = FORBIDDEN,
): WalkResult {
  const findings: string[] = [];
  const seen = new Set<ts.Type>();

  const visit = (type: ts.Type, path: string, depth: number): void => {
    if (depth > 12 || seen.has(type)) return;
    seen.add(type);

    const symbol = type.getSymbol() ?? type.aliasSymbol;
    const name = symbol?.getName();
    const where = declaredInSrc(symbol);

    if (name && where && forbidden.test(name)) {
      findings.push(`${path}: the type ${name} (${where})`);
      return;
    }

    const followArguments = (): void => {
      for (const argument of checker.getTypeArguments(type as ts.TypeReference)) {
        visit(argument, `${path} → <${checker.typeToString(argument)}>`, depth + 1);
      }
    };

    // Not ours (`Promise`, `AbortSignal`, `Uint8Array`): we cannot put a secret in one, so only its
    // type arguments are interesting.
    if (name && !where) {
      followArguments();
      return;
    }

    for (const member of type.getProperties()) {
      const memberName = member.getName();
      if (forbidden.test(memberName)) {
        findings.push(`${path}.${memberName}: a credential-bearing member`);
        continue;
      }
      const declaration = member.declarations?.[0];
      if (!declaration) continue;
      const memberType = checker.getTypeOfSymbolAtLocation(member, declaration);
      visit(memberType, `${path}.${memberName}`, depth + 1);
      for (const signature of memberType.getCallSignatures()) {
        for (const parameter of signature.getParameters()) {
          const parameterDeclaration = parameter.declarations?.[0];
          if (!parameterDeclaration) continue;
          visit(
            checker.getTypeOfSymbolAtLocation(parameter, parameterDeclaration),
            `${path}.${memberName}(${parameter.getName()})`,
            depth + 1,
          );
        }
        visit(signature.getReturnType(), `${path}.${memberName}() →`, depth + 1);
      }
    }

    if (type.isUnionOrIntersection()) {
      for (const part of type.types) visit(part, path, depth + 1);
    }
    followArguments();
  };

  for (const root of roots) visit(root.type, root.label, 0);
  return { findings, visited: seen.size };
}

/**
 * The three Extractor shapes, and all three are walked: a census Source's Extractor is an Extractor,
 * and `CensusExtractor.census` is handed exactly what the other two are handed. A
 * shape left out of this set would be one whose parameters nothing checks.
 */
const EXTRACTOR_INTERFACES = new Set(["Extractor", "AddressableExtractor", "CensusExtractor"]);

/** Every parameter of every member of the Extractor interfaces. */
function extractorParameters(program: ts.Program): { type: ts.Type; label: string }[] {
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(PLUGIN_FILE);
  if (!source) throw new Error(`the plugin contract did not compile: ${PLUGIN_FILE}`);

  const roots: { type: ts.Type; label: string }[] = [];
  for (const statement of source.statements) {
    if (!ts.isInterfaceDeclaration(statement)) continue;
    if (!EXTRACTOR_INTERFACES.has(statement.name.text)) continue;
    for (const member of statement.members) {
      if (!ts.isPropertySignature(member) || !member.type) continue;
      const memberType = checker.getTypeAtLocation(member.type);
      for (const signature of memberType.getCallSignatures()) {
        for (const parameter of signature.getParameters()) {
          roots.push({
            type: checker.getTypeOfSymbolAtLocation(parameter, member),
            label: `${statement.name.text}.${member.name.getText(source)}(${parameter.getName()})`,
          });
        }
      }
    }
  }
  return roots;
}

describe("the type an Extractor is handed", () => {
  it(
    "reaches no credential, no secret and nothing that could produce one",
    () => {
      const program = createProgram();
      const roots = extractorParameters(program);

      // A walk that found no roots would pass the assertion below without checking anything.
      // `AddressableExtractor` declares only `fetchObject`; it inherits `enumerate`, which is
      // covered through `Extractor`. `CensusExtractor` declares both of its own — it has no
      // `enumerate` to inherit, by design  — so both are walked here.
      expect(roots.map((root) => root.label).sort()).toEqual([
        "AddressableExtractor.enumerateParents(context)",
        "AddressableExtractor.enumerateParents(session)",
        "AddressableExtractor.fetchObject(context)",
        "AddressableExtractor.fetchObject(ref)",
        "AddressableExtractor.fetchObject(session)",
        "CensusExtractor.census(context)",
        "CensusExtractor.census(session)",
        "CensusExtractor.fetchObject(context)",
        "CensusExtractor.fetchObject(ref)",
        "CensusExtractor.fetchObject(session)",
        "CensusExtractor.fetchParent(context)",
        "CensusExtractor.fetchParent(parent)",
        "CensusExtractor.fetchParent(session)",
        "Extractor.enumerate(context)",
        "Extractor.enumerate(session)",
      ]);

      const { findings, visited } = walk(program.getTypeChecker(), roots);

      expect(findings).toEqual([]);
      // And it actually walked. `SourceSession` alone has four members and two transports behind
      // it; a walk that stopped at the first frame would report a handful.
      expect(visited).toBeGreaterThan(20);
    },
    TIMEOUT_MS,
  );

  it(
    "would find one — the identical walk, falsified against a type that does carry a secret",
    () => {
      // A test that can only pass is not a test. This runs the *same* `walk` from
      // `SourceCredential`, so a green run above means the walk works rather than that it bailed.
      const program = createProgram();
      const checker = program.getTypeChecker();
      const credentialFile = program.getSourceFile(CREDENTIAL_FILE);
      if (!credentialFile) throw new Error("source-credential.ts is not in the program");

      const alias = credentialFile.statements.find(
        (statement): statement is ts.TypeAliasDeclaration =>
          ts.isTypeAliasDeclaration(statement) && statement.name.text === "SourceCredential",
      );
      if (!alias) throw new Error("SourceCredential is no longer a type alias — update this falsification");

      const { findings } = walk(checker, [
        { type: checker.getTypeAtLocation(alias.type), label: "SourceCredential" },
      ]);

      expect(findings).not.toEqual([]);
      expect(findings.join("\n")).toMatch(/SourceCredentialValue|credential-bearing member/);
    },
    TIMEOUT_MS,
  );

  it(
    "detects a forbidden type reached through several hops, not only one handed over directly",
    () => {
      // The falsification above starts *on* a credential, so it would pass even for a walk that
      // never descended. This one runs the **same walk over the same roots** with the pattern
      // pointed at a type that genuinely is two hops down — `SourceSession.http()` returns an
      // `HttpTransport` — so a green first test means "nothing credential-bearing is reachable"
      // rather than "the walk stopped early".
      const program = createProgram();
      const { findings } = walk(program.getTypeChecker(), extractorParameters(program), /HttpTransport/);

      expect(findings.join("\n")).toContain("HttpTransport");
      expect(findings.join("\n")).toContain("Extractor.enumerate(session).http");
    },
    TIMEOUT_MS,
  );
});

/** A named interface or type alias of `file`, as a walk root. */
function declaredRoot(program: ts.Program, file: string, name: string): { type: ts.Type; label: string } {
  const source = program.getSourceFile(file);
  if (!source) throw new Error(`${file} is not in the program`);
  const statement = source.statements.find(
    (one): one is ts.InterfaceDeclaration | ts.TypeAliasDeclaration =>
      (ts.isInterfaceDeclaration(one) || ts.isTypeAliasDeclaration(one)) && one.name.text === name,
  );
  if (!statement) throw new Error(`${name} is no longer declared in ${file} — update this walk`);
  const checker = program.getTypeChecker();
  return { type: checker.getTypeAtLocation(ts.isTypeAliasDeclaration(statement) ? statement.type : statement.name), label: name };
}

/**
 * **The SQL seam's own types are roots too**. The session access the
 * runtime holds, the adapter's connection handle and the tunnel opener's exported types reach no
 * `password`, `dsn`, `privateKey` or `connectionParameters`: the opener closes over the document, and
 * the `pg.Client` is a private field no type names.
 */
describe("the SQL seam's types — the session access, the adapter's handle, the tunnel opener", () => {
  it(
    "reach no credential, no password and no driver parameters",
    () => {
      const program = createProgram();
      const roots = [
        declaredRoot(program, AUTHORIZER_FILE, "SessionAccess"),
        declaredRoot(program, SQL_ADAPTER_FILE, "SqlOpener"),
        declaredRoot(program, SQL_ADAPTER_FILE, "SqlOpenerDeps"),
        declaredRoot(program, SQL_ADAPTER_FILE, "SqlConnection"),
        declaredRoot(program, TUNNEL_FILE, "TunnelOpener"),
        declaredRoot(program, TUNNEL_FILE, "TunnelOpeners"),
        declaredRoot(program, TUNNEL_FILE, "TunnelRequest"),
        declaredRoot(program, TUNNEL_FILE, "HostKeyTrust"),
      ];

      const { findings, visited } = walk(program.getTypeChecker(), roots);

      expect(findings).toEqual([]);
      expect(visited).toBeGreaterThan(20);
    },
    TIMEOUT_MS,
  );

  it(
    "would find one — the same walk from the document the opener closes over",
    () => {
      const program = createProgram();
      const { findings } = walk(program.getTypeChecker(), [declaredRoot(program, AUTHORIZER_FILE, "DirectConnDocument")]);

      expect(findings.join("\n")).toContain("DirectConnDocument.password: a credential-bearing member");
    },
    TIMEOUT_MS,
  );

  it(
    "would find the Vault's private key — the walk from what the tunnel reads the key through, which no root reaches",
    () => {
      const program = createProgram();
      const { findings } = walk(program.getTypeChecker(), [declaredRoot(program, SSH_TUNNEL_FILE, "VaultSshKeys")]);

      expect(findings.join("\n")).toContain("privateKey");
    },
    TIMEOUT_MS,
  );
});

/** The token the authorizer below signs with. Distinctive, so a hit is never a coincidence. */
const ACCESS_TOKEN = "ya29.a0AfB_by-the-only-secret-in-this-file";

/** The real signer for a stored credential, from the one file allowed to read a plaintext secret. */
function storedSigner(authKind: AuthKind, credential: SourceCredential): Authorizer {
  const access = authorizerFor(authKind, credential);
  if (access.kind !== "http") throw new Error("an HTTP AuthKind answered a SQL access");
  return access.authorize;
}

describe("the value a classifier is handed", () => {
  const transport = (status: number): FetchHttpTransport =>
    new FetchHttpTransport({
      allowedHosts: ["api.test"],
      // The real signer, from the one file allowed to read a plaintext secret.
      authorize: storedSigner(
        { kind: "apiKey", header: "authorization", scheme: "Bearer", apiHosts: ["api.test"] },
        sourceCredentialForTest({ secret: JSON.stringify({ accessToken: ACCESS_TOKEN }) }),
      ),
      // A stubbed `fetch` is not a network, so the resolver is stubbed beside it: `api.test` is a name nobody registered, and on a machine whose resolver
      // answers wildcards it resolves to something the address policy refuses.
      resolveImpl: async () => [{ address: "203.0.113.9", family: 4 }],
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: { errors: [{ reason: "authError" }], code: status } }), {
          status,
          headers: { "content-type": "application/json" },
        }),
    });

  it("⚠ carries no credential, though the request that produced it was signed with one", async () => {
    // The defect, as a test: this is the object `plugin.errorClassifier(thrown)` receives and that
    // Drive's `selection.ts` catches. Before the fix it held the signed request, headers and all.
    const thrown = await transport(401)
      .send({ method: "GET", url: "https://api.test/v1/things" })
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect(thrown).toBeInstanceOf(HttpResponseError);
    const reachable = everyStringReachableFrom(thrown);
    expect(reachable.filter((one) => one.includes(ACCESS_TOKEN))).toEqual([]);
    expect(reachable.filter((one) => /bearer/i.test(one))).toEqual([]);
    // And the header is not merely empty: the request on the error has **two** fields, so there is
    // no `headers` for a later edit to start reading again. (The `headers` that *is* reachable is
    // the response's — `content-type` and friends, which the provider sent us.)
    expect(Object.getOwnPropertyNames((thrown as HttpResponseError).request).sort()).toEqual(["method", "url"]);
    // What a classifier actually needs is still there: `#pauseThrottled` and `errors.ts` read `.url`.
    expect((thrown as HttpResponseError).request.url).toBe("https://api.test/v1/things");
    expect((thrown as HttpResponseError).response.status).toBe(401);
  });

  it("would find one — the same scan, over a request that was signed", () => {
    // A test that can only pass is not a test. The scan is run over the value the transport builds
    // internally, so a green run above means the error is clean rather than that the scan is blind.
    const signed = storedSigner(
      { kind: "apiKey", header: "authorization", scheme: "Bearer", apiHosts: ["api.test"] },
      sourceCredentialForTest({ secret: JSON.stringify({ accessToken: ACCESS_TOKEN }) }),
    )({ method: "GET", url: "https://api.test/v1/things" });

    const reachable = everyStringReachableFrom(signed);

    expect(reachable).toContain("headers");
    expect(reachable.some((one) => one.includes(ACCESS_TOKEN))).toBe(true);
  });

  /**
   * **The Telegram twin**. A Bot API
   * token is not in a header at all: the `telegramPairing` signer writes it into the request **path**,
   * `/bot<token>/getMe` — so what has to be proved is that the value the classifier is handed carries
   * the *unsigned* URL, and that the Bot API client's own error (the one `errors.ts` reads) carries
   * nothing of the request but its method.
   */
  describe("for a Bot API token, which the signer writes into the path", () => {
    const BOT_TOKEN = "7000000022:AAH-the-only-bot-token-in-this-file_xyz";
    const telegramPairing = { kind: "telegramPairing", apiHosts: ["api.test"] } as const;

    const botSession = (): RuntimeSourceSession =>
      new RuntimeSourceSession({
        sourceType: "telegram",
        connectionId: "01920000-0000-7000-8000-000000000022",
        cursor: undefined,
        mode: "full",
        signal: new AbortController().signal,
        http: new FetchHttpTransport({
          allowedHosts: ["api.test"],
          authorize: storedSigner(telegramPairing, sourceCredentialForTest({ secret: JSON.stringify({ accessToken: BOT_TOKEN }) })),
          // A stubbed `fetch` is not a network, so the resolver is stubbed beside it.
          resolveImpl: async () => [{ address: "203.0.113.9", family: 4 }],
          fetchImpl: async () =>
            new Response(JSON.stringify({ ok: false, error_code: 401, description: "Unauthorized" }), {
              status: 401,
              headers: { "content-type": "application/json" },
            }),
        }),
      });

    it("⚠ carries no token, though the request that produced it had one in its path", async () => {
      const thrown = await callBotApi(botSession(), { botApiBaseUrl: "https://api.test" }, "getMe").then(
        () => undefined,
        (error: unknown) => error,
      );

      expect(thrown).toBeInstanceOf(BotApiError);
      const reachable = everyStringReachableFrom(thrown);
      expect(reachable.filter((one) => one.includes(BOT_TOKEN))).toEqual([]);
      // Nor its secret half alone, the part after the colon.
      expect(reachable.filter((one) => one.includes(BOT_TOKEN.split(":")[1] ?? ""))).toEqual([]);
      expect(reachable.filter((one) => one.includes("/bot"))).toEqual([]);
      // What the classifier needs is there, and it reads a dead token.
      expect((thrown as BotApiError).method).toBe("getMe");
      expect((thrown as BotApiError).status).toBe(401);
      expect(classifyTelegramError(thrown).kind).toBe("credentialStale");
    });

    it("…and the transport's own error on the way carries the unsigned URL", async () => {
      const thrown = await botSession()
        .http()
        .send({ method: "POST", url: "https://api.test/getMe" })
        .then(
          () => undefined,
          (error: unknown) => error,
        );

      expect(thrown).toBeInstanceOf(HttpResponseError);
      expect(everyStringReachableFrom(thrown).filter((one) => one.includes(BOT_TOKEN))).toEqual([]);
      expect((thrown as HttpResponseError).request.url).toBe("https://api.test/getMe");
    });

    it("would find one — the same scan, over the request the signer built", () => {
      const signed = storedSigner(
        telegramPairing,
        sourceCredentialForTest({ secret: JSON.stringify({ accessToken: BOT_TOKEN }) }),
      )({ method: "POST", url: "https://api.test/getMe" });

      const reachable = everyStringReachableFrom(signed);

      expect(reachable.some((one) => one.includes(`/bot${BOT_TOKEN}/getMe`))).toBe(true);
    });
  });
});

/**
 * **A thrown `SqlFailure` carries no host, user, database or address**. `pg`'s and Node's error texts quote all four — the role in a login refusal, the database in a
 * `3D000`, the dialled address and port in a socket error, the typed name and the certificate in a TLS
 * one — and a classifier's `reason` is persisted. So each real text goes through what the adapter does
 * with it (`readFact` → `firstSpecificFact` → `SqlFailure`), and the value a classifier would be handed
 * is scanned. The adapter's own failures, against a real server, are scanned again in
 * `test/integration/sql-adapter.test.ts`.
 */
describe("the SqlFailure a classifier is handed", () => {
  // Synthetic, and each distinctive enough that a hit is never a coincidence.
  const HOST = "db.customer-scrub.test";
  const ROLE = "moat8_scrub_reader";
  const DATABASE = "scrub_warehouse";

  function databaseError(sqlstate: string, severity: string, message: string, extra: Partial<pg.DatabaseError> = {}): pg.DatabaseError {
    const error = new pg.DatabaseError(message, message.length, "error");
    return Object.assign(error, { code: sqlstate, severity, ...extra });
  }

  /** A real `ECONNREFUSED` from Node, quoting the address and port it dialled. */
  async function refusedConnection(): Promise<{ error: Error; port: number }> {
    const server = createServer();
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const { port } = server.address() as { port: number };
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    const error = await new Promise<Error>((resolveError) => connectSocket({ host: "127.0.0.1", port }).once("error", resolveError));
    return { error, port };
  }

  function failureFrom(stage: SqlStage, thrown: unknown): SqlFailure {
    return new SqlFailure({ stage, ...failureFields(firstSpecificFact([readFact(thrown)])), connectionLost: true });
  }

  it("⚠ keeps the fact and drops every word the driver said around it", async () => {
    const { error: refused, port } = await refusedConnection();
    // Node's own text for a certificate issued to another name, quoting both names and the certificate.
    const altname = checkServerIdentity(HOST, {
      subject: { CN: "other.customer-scrub.test" },
      subjectaltname: "DNS:other.customer-scrub.test",
    } as never);
    const cases: [SqlStage, unknown, string][] = [
      ["auth", databaseError("28P01", "FATAL", `password authentication failed for user "${ROLE}"`), "auth: 28P01"],
      ["auth", databaseError("3D000", "FATAL", `database "${DATABASE}" does not exist`), "auth: 3D000"],
      [
        "statement",
        databaseError("42501", "ERROR", `permission denied for table scrub_orders`, {
          detail: `role "${ROLE}" on ${HOST}`,
          hint: `GRANT SELECT ON scrub_orders TO ${ROLE}`,
          where: `SQL statement "SELECT 1 FROM ${DATABASE}.public.scrub_orders"`,
          schema: "public",
          table: "scrub_orders",
        }),
        "statement: 42501",
      ],
      ["connect", refused, "connect: ECONNREFUSED"],
      ["tls", altname, "tls: ERR_TLS_CERT_ALTNAME_INVALID"],
    ];

    const quoted = [HOST, ROLE, DATABASE, "127.0.0.1", `:${port}`, "other.customer-scrub.test", "scrub_orders"];
    for (const [stage, thrown, message] of cases) {
      // The real text does quote them: otherwise this proves nothing.
      expect(everyStringReachableFrom(thrown).some((one) => quoted.some((word) => one.includes(word)))).toBe(true);

      const failure = failureFrom(stage, thrown);
      expect(failure.message).toBe(message);
      const reachable = everyStringReachableFrom(failure);
      expect(reachable.filter((one) => quoted.some((word) => one.includes(word)))).toEqual([]);
      expect(Object.keys(failure).sort()).toEqual(["code", "connectionLost", "hostKey", "name", "sqlstate", "stage"]);
    }
  });
});

it("a direct operation context reaches no secrets, repositories, Manifest, Buffer or reader lifecycle", () => {
  const program = createProgram();
  const roots = ["SourceOperationContext", "SourceWriteOperationContext"].map(name => declaredRoot(program, OPERATION_FILE, name));
  const {findings, visited} = walk(program.getTypeChecker(), roots, /credential|secret|accesstoken|refreshtoken|apikey|password|repository|manifest|\bBuffer\b|readObjects|cursor|readMode/i);
  expect(findings).toEqual([]);
  expect(visited).toBeGreaterThan(10);
}, TIMEOUT_MS);
