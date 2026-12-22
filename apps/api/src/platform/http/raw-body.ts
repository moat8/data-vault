import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * **A body read as bytes, for the one route that must see them before anything parses them**.
 *
 * Telegram's webhook has to answer a malformed or unexpected update itself — with a `200`, because
 * retrying the same bytes cannot succeed — and has to check the secret header before any JSON is
 * parsed. Nest's global JSON parser would answer `400` for bad JSON and `413` above 100 kB before any
 * handler ran. So `configureWireContract` mounts this on that one path, ahead of the global parsers,
 * and the body-parser behind it skips a request whose stream has already been read.
 *
 * ⚠⚠ **Never a JSON parser on a path of its own.** Nest turns its global JSON parser off when *any*
 * router layer is a function named `jsonParser`, so a path-scoped `express.json()` would silently
 * stop JSON parsing for every other route. This one is named for what it is.
 *
 * **The mount point only.** `app.use(path, …)` also matches every path below `path`; those are not the
 * webhook, so they pass through untouched and get the global parsers like any other route.
 *
 * **Over the ceiling** it keeps nothing, reads the rest of the body off and answers `413` when it
 * ends — what body-parser itself does (`read.js`'s `dump`), so this path exposes no more than every
 * other route already does. Answering first and closing would cut a sender off mid-upload, and it
 * would see a broken pipe instead of the answer.
 *
 * Written here rather than taken from `body-parser`, which is not this app's dependency: what it owes
 * is exactly three things — the bytes, the ceiling, and `next`.
 */
export function rawBodyUpTo(limitBytes: number, oauth = false) {
  return function webhookRawBody(request: BodyRequest, response: ServerResponse, next: (error?: unknown) => void): void {
    if (!atMountPoint(request)) {
      next();
      return;
    }
    readBodyUpTo(request, response, limitBytes, next, (bytes) => {
      request.body = bytes;
      next();
    }, oauth);
  };
}

/**
 * **A JSON body with a ceiling of its own, for the routes the global 100 kB cannot serve**. The two database routes take a pasted CA — AWS's
 * whole bundle is 165 KB — so they parse up to 512 KiB here, mounted ahead of the global parsers like
 * the webhook's raw body; the Device's `prepare` takes up to 1 MiB of paths the same way. Every
 * other route keeps the 100 kB.
 *
 * ⚠⚠ **Named `databaseJsonBody`, never `jsonParser`** — the header's warning, and the reason this is
 * not a path-scoped `express.json()`: Nest turns its global JSON parser off when any router layer has
 * that name. Only a JSON content type is read; anything else passes through to the global parsers,
 * which answer it as they answer it everywhere. A body that is not JSON is `400 validation_failed`,
 * over the ceiling `413`, and once it has been read the global parser skips the request (its stream
 * has finished).
 */
export function jsonBodyUpTo(limitBytes: number) {
  return function databaseJsonBody(request: BodyRequest, response: ServerResponse, next: (error?: unknown) => void): void {
    if (!atMountPoint(request) || !isJson(request.headers["content-type"])) {
      next();
      return;
    }
    readBodyUpTo(request, response, limitBytes, next, (bytes) => {
      try {
        request.body = bytes.length === 0 ? {} : (JSON.parse(bytes.toString("utf8")) as unknown);
      } catch {
        answer(response, 400);
        return;
      }
      next();
    });
  };
}

type BodyRequest = IncomingMessage & { body?: unknown };

/** Under a mount, Express hands on the rest of the path: `/` (or `/?…`) is the mount point itself. */
function atMountPoint(request: IncomingMessage): boolean {
  const below = (request.url ?? "/").split("?")[0];
  return below === "/" || below === "";
}

function isJson(contentType: string | undefined): boolean {
  const type = (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  return type === "application/json" || type.endsWith("+json");
}

/** The envelope body-parser's refusals map to on every other route: nothing about the body. */
function answer(response: ServerResponse, status: 400 | 413, oauth = false): void {
  response.statusCode = status;
  if (oauth) response.setHeader("cache-control", "no-store");
  response.setHeader("content-type", "application/json; charset=utf-8");
  response.end(
    JSON.stringify(
      oauth ? {error: "invalid_request", error_description: status === 413 ? "Request body too large" : "Invalid request body"} : status === 413
        ? { error: "payload_too_large", message: "Request body too large" }
        : { error: "validation_failed", message: "Request failed validation" },
    ),
  );
}

/** The bytes, or the ceiling: see {@link rawBodyUpTo}'s docblock for how a body over it is answered. */
function readBodyUpTo(
  request: IncomingMessage,
  response: ServerResponse,
  limitBytes: number,
  next: (error?: unknown) => void,
  onBody: (bytes: Buffer) => void,
  oauth = false,
): void {
  const chunks: Buffer[] = [];
  let size = 0;
  let settled = false;

  // Over the ceiling: read off, then `413`.
  const refuse = (): void => {
    settled = true;
    chunks.length = 0;
    if (request.readableEnded) answer(response, 413, oauth);
    else request.once("end", () => answer(response, 413, oauth));
    request.resume();
  };

  const declared = Number(request.headers["content-length"]);
  if (Number.isFinite(declared) && declared > limitBytes) {
    refuse();
    return;
  }

  request.on("data", (chunk: Buffer) => {
    if (settled) return;
    size += chunk.length;
    if (size > limitBytes) {
      refuse();
      return;
    }
    chunks.push(chunk);
  });
  request.on("end", () => {
    if (settled) return;
    settled = true;
    onBody(Buffer.concat(chunks));
  });
  request.on("error", (error) => {
    if (settled) return;
    settled = true;
    if (oauth) answer(response, 400, true);
    else next(error);
  });
}
