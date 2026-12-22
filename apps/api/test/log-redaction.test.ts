import { afterEach, describe, expect, it, vi } from "vitest";
import { REDACTED_URL, REDACTED_VALUE, RedactingConsoleLogger, redactForLog } from "../src/platform/http/log-redaction.js";

/**
 * **No log line contains an authorization code**.
 *
 * The finding this defends against is concrete: the prototype wrote
 * `GET /api/auth/google/callback?code=4/0A…` verbatim into an unrotated log, so anyone with log access
 * could complete somebody's sign-in. These tests are over the redactor itself — a pure function —
 * plus one over the logger that installs it, because a correct redactor that is not wired in
 * proves nothing.
 */

/** Shaped like the real thing: Google's codes start `4/0A` and run ~70 characters. */
const AUTHORIZATION_CODE = "4/0AeanS0bQ7xk3JmYb-vN2pRfL9tXwZ1cQhG5aKdEuI8oPmS4rT6yUvWxYzA0bCdEfGh";

describe("redactForLog", () => {
  it("replaces the whole callback URL, not just the code parameter", () => {
    const line = `GET https://vault.example.com/api/auth/google/callback?code=${AUTHORIZATION_CODE}&state=abc 302`;

    const redacted = redactForLog(line);

    expect(redacted).not.toContain(AUTHORIZATION_CODE);
    expect(redacted).not.toContain("state=abc");
    expect(redacted).toBe(`GET ${REDACTED_URL} 302`);
  });

  it("redacts the bare path form too — the shape Nest and express log most often", () => {
    const redacted = redactForLog(`Mapped route /api/auth/google/callback?code=${AUTHORIZATION_CODE}`);

    expect(redacted).not.toContain(AUTHORIZATION_CODE);
    expect(redacted).toContain(REDACTED_URL);
  });

  it("redacts a URL carrying a code even when its path is one we never named", () => {
    // Rule 1 is a path list *and* a parameter list, so a redirect we do not own is still covered.
    const redacted = redactForLog(`https://partner.example.com/whatever?code=${AUTHORIZATION_CODE}`);

    expect(redacted).not.toContain(AUTHORIZATION_CODE);
    expect(redacted).toBe(REDACTED_URL);
  });

  it("masks a secret assignment outside any URL — a form body quoted into an error", () => {
    const redacted = redactForLog(
      `token endpoint rejected: grant_type=authorization_code&code=${AUTHORIZATION_CODE}&client_secret=hunter2`,
    );

    expect(redacted).not.toContain(AUTHORIZATION_CODE);
    expect(redacted).not.toContain("hunter2");
    expect(redacted).toContain("code=[redacted]");
    expect(redacted).toContain("client_secret=[redacted]");
  });

  it("redacts an id_token, an access token and a session token wherever they appear", () => {
    const redacted = redactForLog(
      "id_token=eyJhbGciOiJSUzI1NiJ9.payload.signature access_token=ya29.secret session=abc123",
    );

    expect(redacted).not.toContain("eyJhbGciOiJSUzI1NiJ9");
    expect(redacted).not.toContain("ya29.secret");
    expect(redacted).not.toContain("abc123");
  });

  it("masks a bare Bearer credential, which carries no `=` for rule 2 to find", () => {
    // ⚠ A header dump is the single most likely way a live access token reaches a log line, and an
    // `Authorization` header has no `=` and no quotes — so neither of the older rules could see one.
    // Google's Source access tokens look exactly like this.
    const redacted = redactForLog('{"authorization":"Bearer ya29.a0AfB_byC-secret_token-value"}');

    expect(redacted).not.toContain("ya29.a0AfB_byC-secret_token-value");
    // The scheme word survives: *a bearer header was present* is useful and reveals nothing.
    expect(redacted).toContain("Bearer [redacted]");
  });

  it("masks a bearer token in a header line and in a stack trace alike", () => {
    expect(redactForLog("authorization: Bearer abc.def.ghi")).toBe("authorization: Bearer [redacted]");
    expect(redactForLog("at send (Bearer eyJhbGciOiJIUzI1NiJ9.body.sig)")).not.toContain("eyJhbGciOiJIUzI1NiJ9");
  });

  it("masks a bare Basic credential the same way it masks Bearer", () => {
    // Notion's token endpoint takes the client as `Authorization: Basic base64(id:secret)`; the
    // header carries no `=` and no quotes, so it needs the same rule Bearer does.
    const basic = Buffer.from("client-id:client-secret").toString("base64");
    const redacted = redactForLog(`authorization: Basic ${basic}`);

    expect(redacted).not.toContain(basic);
    expect(redacted).toBe("authorization: Basic [redacted]");
  });

  it("masks the JSON form of every name it masks in the `name=value` form", () => {
    // ⚠ Rule 2 only ever saw `=`. A token endpoint's response, or a request body serialised into an
    // error message — which is how a `fetch` failure usually reaches a log — went through untouched.
    const redacted = redactForLog(
      'token exchange failed: {"client_secret":"hunter2","refresh_token":"1//0gSecretRefresh",' +
        '"access_token": "ya29.live", "expires_in": 3600}',
    );

    expect(redacted).not.toContain("hunter2");
    expect(redacted).not.toContain("1//0gSecretRefresh");
    expect(redacted).not.toContain("ya29.live");
    expect(redacted).toContain('"client_secret":"[redacted]"');
    // And it leaves the fields that are not secrets alone, so the line is still worth reading.
    expect(redacted).toContain('"expires_in": 3600');
  });

  it("masks a webhook secret by its Bot API name, in both forms", () => {
    const secret = "Zm9vYmFyYmF6cXV4cXV1eGNvcmdlZ3JhdWx0Z2FycGx5";
    const redacted = redactForLog(
      `setWebhook failed: {"url":"https://vault.test/api/telegram/webhook","secret_token":"${secret}"} ` +
        `secret_token=${secret}`,
    );

    expect(redacted).not.toContain(secret);
    expect(redacted).toContain('"secret_token":"[redacted]"');
  });

  it("redacts a URL carrying IBKR's Flex token as `t`, and masks `t=` outside one", () => {
    const token = "123456789012345678901234";
    const url = `https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService/SendRequest?q=7&v=3&t=${token}`;

    const redacted = redactForLog(`GET ${url} failed; retried with t=${token}`);

    expect(redacted).not.toContain(token);
    expect(redacted).toBe(`GET ${REDACTED_URL} failed; retried with t=${REDACTED_VALUE}`);
  });

  describe("a database password [postgres-connector spec §8.2, §12.4]", () => {
    const PASSWORD = `pa ss 'q' "d" \\ tail-4f2a`;

    it("masks the JSON member, escapes and all — a serialised request body", () => {
      const redacted = redactForLog(`body: ${JSON.stringify({ database: { user: "moat8_reader", password: PASSWORD } })}`);

      expect(redacted).not.toContain("tail-4f2a");
      expect(redacted).toContain('"password":"[redacted]"');
      // `database` itself is not a name to redact: the route's fields are useful to an operator.
      expect(redacted).toContain('"user":"moat8_reader"');
    });

    it("masks a password assignment", () => {
      expect(redactForLog("password=hunter2 sslmode=require")).toBe("password=[redacted] sslmode=require");
    });

    it("masks the userinfo of any scheme://user:pass@, whatever the scheme and the characters", () => {
      for (const url of [
        "postgres://moat8_reader:s3cr%27t@db.example.test:5432/shop",
        "postgresql://u:p@a$s:w@rd@db.example.test/shop",
        "redis://:only-a-password@cache.example.test:6379",
        "ssh://bastion-user:hunter2@bastion.example.test",
        // A raw `/ ? # ' \` in a password: the characters a real one holds (§8.3).
        "postgres://reader:p/w?x#y'z\\s3cr@db.example.test/shop",
      ]) {
        const redacted = redactForLog(`dialled ${url} and failed`);
        expect(redacted, url).not.toMatch(/s3cr|a\$s|only-a-password|hunter2|p\/w/);
        expect(redacted, url).toContain(`${REDACTED_VALUE}@`);
      }
    });

    it("leaves a URL with no userinfo, and an email address, alone", () => {
      const line = "https://db.example.test/shop and a@customer.test";
      expect(redactForLog(line)).toBe(line);
    });
  });

  it("leaves an ordinary line alone — a redactor that eats everything gets turned off", () => {
    const line = "Mapped {/health, GET} route in 3ms — https://vault.example.com/health";

    expect(redactForLog(line)).toBe(line);
  });

  it("redacts checkout capabilities and portal session URLs wherever they occur", () => {
    for (const url of [
      "/app/billing/pay?_ptxn=txn-secret&unknown=other-secret",
      "https://sandbox.example.test/app/billing/pay?_ptxn=txn-secret",
      "https://sandbox-customer-portal.paddle.com/session/portal-secret",
      "https://customer-portal.paddle.com/session/portal-secret",
    ]) expect(redactForLog(`failed ${url}`)).toBe(`failed ${REDACTED_URL}`);
    expect(redactForLog("_ptxn=txn-secret paddle_api_key=api-secret")).toBe("_ptxn=[redacted] paddle_api_key=[redacted]");
  });
  it("redacts the whole signed Paddle invoice PDF capability", () => {
    const url = "https://paddle-production-invoice-service-pdfs.s3.amazonaws.com/invoices/customer-invoice.pdf?X-Amz-Credential=credential-secret&X-Amz-Signature=signature-secret";
    expect(redactForLog(`Location: ${url}`)).toBe(`Location: ${REDACTED_URL}`);
    expect(redactForLog(JSON.stringify({url}))).toBe(JSON.stringify({url: REDACTED_URL}));
  });

  it("redacts every /api/auth/ URL, so a future auth route inherits the rule instead of needing one", () => {
    expect(redactForLog("GET /api/auth/google/start?foo=bar")).toBe(`GET ${REDACTED_URL}`);
    expect(redactForLog("GET /api/auth/something/not/yet/written?x=1")).toBe(`GET ${REDACTED_URL}`);
  });
});

describe("RedactingConsoleLogger", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function captureStdout(): { lines: string[]; stdout: string[]; stderr: string[] } {
    const captured: string[] = [];
    const stdout: string[] = [];
    const stderr: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      captured.push(String(chunk));
      stdout.push(String(chunk));
      return true;
    });
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      captured.push(String(chunk));
      stderr.push(String(chunk));
      return true;
    });
    return { lines: captured, stdout, stderr };
  }

  it("redacts what it actually writes — the wiring, not just the function", () => {
    const output = captureStdout();
    const logger = new RedactingConsoleLogger();

    logger.log(`GET /api/auth/google/callback?code=${AUTHORIZATION_CODE}`);

    expect(output.lines.join("")).not.toContain(AUTHORIZATION_CODE);
    expect(output.lines.join("")).toContain(REDACTED_URL);
  });

  it("redacts an Error's message and stack, which is how a URL usually reaches a log", () => {
    const output = captureStdout();
    const logger = new RedactingConsoleLogger();
    const error = new Error(`request to /api/auth/google/callback?code=${AUTHORIZATION_CODE} failed`);

    logger.error("unhandled exception", error.stack);

    expect(output.lines.join("")).not.toContain(AUTHORIZATION_CODE);
  });

  it("masks a sensitive key in a structured log object, whatever its value holds [spec §12.4, §17 C12]", () => {
    // Masking by content alone let `{ password }` through: nothing in `x` looks like an assignment.
    const output = captureStdout();
    const logger = new RedactingConsoleLogger();

    logger.warn({ password: "x y 'z' \\ secret-9c1d", host: "db.example.test", nested: { token: "t0k3n" } });

    const written = output.lines.join("");
    expect(written).not.toContain("secret-9c1d");
    expect(written).not.toContain("t0k3n");
    expect(written).toContain("db.example.test");
  });

  it("writes structured redacted JSON lines on both streams", () => {
    const output = captureStdout();
    const logger = new RedactingConsoleLogger({ json: true, colors: false });
    const diagnostic = {
      event: "http_error",
      password: "json-password-sentinel",
      nested: { token: "json-token-sentinel" },
      text: `first\nsecond /api/auth/google/callback?code=${AUTHORIZATION_CODE}`,
    };

    logger.log({ event: "http_request", status: 503 }, "Http");
    logger.error(diagnostic, "Http");

    expect(output.stdout).toHaveLength(1);
    expect(output.stderr).toHaveLength(1);
    const written = output.lines.join("");
    const records = written.trimEnd().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ level: "log", context: "Http", message: { event: "http_request", status: 503 } });
    expect(records[1]).toMatchObject({
      level: "error",
      context: "Http",
      message: { event: "http_error", password: REDACTED_VALUE, nested: { token: REDACTED_VALUE } },
    });
    for (const secret of ["json-password-sentinel", "json-token-sentinel", AUTHORIZATION_CODE]) {
      expect(written).not.toContain(secret);
    }
    expect(written).not.toContain("\u001b");
  });

  it("installs JSON redaction for HTTP roles and preserves background formatting", async () => {
    // The redactor is only worth anything if it is the process's logger. `main.api.ts` passes an
    // instance to `NestFactory.create`; this asserts the source says so, because booting a second
    // Nest app here to read back a private field would prove less for more.
    const { readFileSync } = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    for (const entrypoint of ["main.api.ts", "main.admin.ts", "main.assistant.ts"]) {
      const source = readFileSync(fileURLToPath(new URL(`../src/${entrypoint}`, import.meta.url)), "utf8");
      expect(source).toContain("new RedactingConsoleLogger({ json: true, colors: false })");
    }
    for (const entrypoint of ["main.worker.ts", "main.cron.ts"]) {
      const source = readFileSync(fileURLToPath(new URL(`../src/${entrypoint}`, import.meta.url)), "utf8");
      expect(source).toContain("new RedactingConsoleLogger()");
    }
  });
});
