import { randomUUID } from "node:crypto";
import { z } from "zod";
import { HttpResponseError, toHttpResponse, type HttpRequest, type HttpResponse, type HttpTransport } from "../transport.js";

const bounded = z.string().max(8192).refine((value) => !/[\u0000-\u001f\u007f]/.test(value));
const descriptor = z.object({
  version: z.literal(1), name: bounded.min(1).max(1024), mime: bounded.max(256).optional(),
  declaredSize: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  content: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("providerRequest"), url: bounded.min(1) }).strict(),
    z.object({ kind: z.literal("inlineText"), media: z.enum(["plain", "html"]), text: z.string().max(32 * 1024 * 1024) }).strict(),
  ]),
}).strict();
export type DeferredFile = z.infer<typeof descriptor>;
export class DeferredFileMalformed extends Error {
  constructor() { super("the worker supplied a malformed deferred file descriptor"); this.name = "DeferredFileMalformed"; }
}
export function deferredFileOf(value: unknown): DeferredFile | undefined {
  if (value === undefined) return undefined;
  const result = descriptor.safeParse(value);
  if (!result.success) throw new DeferredFileMalformed();
  return result.data;
}
export class WorkerContentRefused extends Error {
  constructor() { super("the worker may request only declared provider metadata"); this.name = "WorkerContentRefused"; }
}
const GRAPH = new Set(["onedrive", "word", "powerpoint", "onenote", "sharepoint"]);
const SEGMENT = "[^/]+";
const DRIVE_PATH = new RegExp(`^/v1\\.0/(?:me/drive|drives/${SEGMENT})(?:/(?:root(?:/children)?|items/${SEGMENT}(?:/children)?))?$`);
const GRAPH_ORIGIN = "https://graph.microsoft.com";
const CODE_ORIGINS: Readonly<Record<string, string>> = { github: "https://api.github.com", gitlab: "https://gitlab.com", bitbucket: "https://api.bitbucket.org" };
function metadataRequest(source: string, request: HttpRequest): void {
  let url: URL, path: string;
  try { url = new URL(request.url); path = decodeURIComponent(url.pathname); } catch { throw new WorkerContentRefused(); }
  const origin = source === "box" ? "https://api.box.com" : GRAPH.has(source) ? GRAPH_ORIGIN : CODE_ORIGINS[source];
  if (request.method !== "GET" || !origin || url.origin !== origin || url.username || url.password || url.hash) throw new WorkerContentRefused();
  const reference = source === "github" && /^\/repos\/[^/]+\/[^/]+\/commits\/[^/]+$/.test(url.pathname)
    || source === "gitlab" && /^\/api\/v4\/projects\/[1-9]\d*\/repository\/commits\/[^/]+$/.test(url.pathname)
    || source === "bitbucket" && /^\/2\.0\/repositories\/[^/]+\/[^/]+\/refs\/branches\/[^/]+$/.test(url.pathname);
  if (/[\u0000-\u001f\u007f\\]/.test(path) || /%(?:2f|5c|00)/i.test(path) || /%5c/i.test(url.pathname) || !reference && /%2f/i.test(url.pathname)) throw new WorkerContentRefused();
  if (reference) path = url.pathname;
  const accept = Object.entries(request.headers ?? {}).find(([key]) => key.toLowerCase() === "accept")?.[1];
  if (accept && accept !== "*/*" && !accept.split(",").every((item) => /^(?:application\/json|application\/vnd\.github(?:\.v3)?\+json)(?:\s*;.*)?$/i.test(item.trim()))) throw new WorkerContentRefused();
  if ([...url.searchParams].some(([key, value]) => /[\u0000-\u001f\u007f]/.test(key + value) || /^(?:format|alt|download|raw)$/i.test(key) && !(source === "bitbucket" && key === "format" && value === "meta"))) throw new WorkerContentRefused();
  const queryKeys = new Set(source === "box" ? ["fields", "limit", "offset", "usemarker", "marker"]
    : GRAPH.has(source) ? ["$select", "$expand", "$top", "$skip", "$skiptoken", "$count", "$orderby", "$filter", "includeHiddenFolders"]
    : source === "github" ? ["per_page", "page", "sha", "since", "state", "sort", "direction", "recursive"]
    : source === "gitlab" ? ["membership", "simple", "per_page", "page", "ref", "path", "scope", "state", "order_by", "sort"]
    : ["format", "pagelen", "page", "after", "before", "cursor", "fields", "q", "sort"]);
  if ([...url.searchParams.keys()].some((key) => !queryKeys.has(key))) throw new WorkerContentRefused();
  if (GRAPH.has(source) && [...url.searchParams].some(([key, value]) => key === "$expand" && !["sections", "fields", "canvasLayout"].includes(value) || key === "$select" && /(?:^|,)(?:content|contentBytes|@microsoft\.graph\.downloadUrl)(?:,|$)/i.test(value))) throw new WorkerContentRefused();
  let allowed = false;
  if (source === "box") {
    allowed = /^\/2\.0\/(?:users\/me|folders\/[^/]+(?:\/(?:items|collaborations))?|files\/[^/]+(?:\/(?:comments|collaborations))?|comments\/[^/]+|collaborations\/[^/]+)$/.test(path);
  } else if (["onedrive", "word", "powerpoint"].includes(source)) {
    allowed = path === "/v1.0/me" || DRIVE_PATH.test(path);
  } else if (source === "onenote") {
    allowed = path === "/v1.0/me" || /^\/v1\.0\/me\/onenote\/(?:notebooks(?:\/[^/]+(?:\/(?:sections|sectionGroups))?)?|sectionGroups\/[^/]+\/(?:sections|sectionGroups)|sections\/[^/]+(?:\/pages)?|pages\/[^/]+)$/.test(path);
  } else if (source === "sharepoint") {
    allowed = path === "/v1.0/me" || /^\/v1\.0\/sites\/(?!root(?:\/|$))[^/]+(?:\/(?:lists(?:\/[^/]+(?:\/items(?:\/[^/]+)?)?)?|drives|pages\/(?:microsoft\.graph\.sitePage|[^/]+\/microsoft\.graph\.sitePage)))?$/.test(path) || /^\/v1\.0\/drives\//.test(path) && DRIVE_PATH.test(path);
  } else if (source === "github") {
    allowed = path === "/user" || /^\/repos\/[^/]+\/[^/]+(?:\/(?:commits(?:\/[^/]+)?|git\/trees\/[0-9a-f]{40,64}|pulls(?:\/[1-9]\d*(?:\/(?:files|comments))?)?))?$/.test(path);
  } else if (source === "gitlab") {
    allowed = path === "/api/v4/user" || path === "/api/v4/projects" || /^\/api\/v4\/projects\/[1-9]\d*(?:\/(?:repository\/(?:commits\/[^/]+|tree)|issues|merge_requests))?$/.test(path);
  } else if (source === "bitbucket") {
    allowed = path === "/2.0/user" || /^\/2\.0\/(?:workspaces\/[^/]+|repositories\/[^/]+(?:\/[^/]+(?:\/refs\/branches\/[^/]+)?)?)$/.test(path)
      || /^\/2\.0\/repositories\/[^/]+\/[^/]+\/src\/[0-9a-f]{40,64}(?:\/.*)?$/.test(path) && url.searchParams.getAll("format").length === 1 && url.searchParams.get("format") === "meta";
  }
  if (!allowed) throw new WorkerContentRefused();
}

function metadataResponse(source: string, response: HttpResponse, request: HttpRequest): HttpResponse {
  if (response.status >= 300) {
    const headers = Object.fromEntries(Object.entries(response.headers).filter(([key, value]) => value.length <= 256 && (
      ["x-ratelimit-remaining", "x-ratelimit-reset"].includes(key.toLowerCase()) ? /^\d+$/.test(value)
        : key.toLowerCase() === "retry-after" && (/^\d+(?:\.\d+)?$/.test(value) || /^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value))
    )));
    const codes = new Set(["InvalidAuthenticationToken", "ErrorAccessDenied", "AccessDenied", "accessDenied", "itemNotFound", "ErrorItemNotFound", "TooManyRequests", "activityLimitReached", "serviceNotAvailable", "generalException", "invalidRequest", "resourceNotFound", "unauthenticated", "rate_limit_exceeded", "access_denied_insufficient_permissions", "not_found", "invalid_token", "unauthorized", "forbidden"]);
    let code: unknown, emptyRepository = false;
    try {
      const error = response.json<{ error?: { code?: unknown }; code?: unknown; message?: unknown }>();
      code = error.error?.code ?? error.code;
      // GitHub documents 409 for empty OR unavailable repositories. Only the exact empty response
      // on commit resolution is translated; arbitrary provider messages remain private.
      emptyRepository = source === "github" && response.status === 409
        && /^\/repos\/[^/]+\/[^/]+\/commits\/[^/]+$/.test(new URL(request.url).pathname)
        && error.message === "Git Repository is empty.";
    } catch { /* Status is sufficient even for an HTML authentication refusal. */ }
    const body = emptyRepository ? { error: { code: "EMPTY_REPOSITORY" } }
      : typeof code === "string" && codes.has(code) ? { error: { code } } : {};
    return toHttpResponse(response.status, { ...headers, "content-type": "application/json" }, Buffer.from(JSON.stringify(body)));
  }
  const headers = Object.fromEntries(Object.entries(response.headers).filter(([key]) => !["location", "set-cookie", "cookie"].includes(key.toLowerCase())));
  if (response.body.length === 0 && response.status === 204) return toHttpResponse(response.status, headers, response.body);
  if (!/^(?:application\/json|[^;]+\+json)(?:;|$)/i.test(headers["content-type"] ?? "")) throw new WorkerContentRefused();
  const marker = `@@metadata-${randomUUID()}@@`;
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(response.body), (key, value: unknown, context?: { source?: string }) => {
      if (GRAPH.has(source) && ["@microsoft.graph.downloadUrl", "contentBytes"].includes(key)) return undefined;
      if (source === "github" && ["download_url", "raw_url", "content"].includes(key)) return undefined;
      if (typeof value === "number" && context?.source && /^-?\d+$/.test(context.source) && !Number.isSafeInteger(value)) return BigInt(context.source);
      return value;
    });
  } catch { throw new WorkerContentRefused(); }
  if (typeof json !== "object" || json === null) throw new WorkerContentRefused();
  const text = JSON.stringify(json, (_key, value: unknown) => typeof value === "bigint" ? `${marker}${value}` : value)
    .replaceAll(new RegExp(`"${marker}(-?\\d+)"`, "g"), "$1");
  return toHttpResponse(response.status, headers, Buffer.from(text));
}
/** Outer boundary: content routes are refused before the inner budget or network is reached. */
export function metadataOnlyTransport(source: string, inner: HttpTransport): HttpTransport {
  return { async send(request) {
    metadataRequest(source, request);
    try { return metadataResponse(source, await inner.send(request), request); }
    catch (error) {
      if (error instanceof HttpResponseError) throw new HttpResponseError(request, metadataResponse(source, error.response, request));
      throw error;
    }
  } };
}
