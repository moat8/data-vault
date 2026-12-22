import { isSourceWorkStopped } from "../../billing/source-work-policy.js";
import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import type { SourceSession } from "../source-session.js";
import { SourceReadAborted } from "../source-outcome.js";
import { HttpResponseError, ResponseTooLarge, toHttpResponse, type HttpRequest, type HttpResponse, type HttpTransport } from "../transport.js";
import { DeferredFileMalformed, type DeferredFile } from "./deferred-file.js";
import type { VendoredEntityDump } from "./vendored-entity.js";
import { MAX_WAITED_RETRY_AFTER_MS, retryAfterMsOf } from "./worker-channel.js";

function contentRefused(): SourceReadAborted {
  return new SourceReadAborted({ kind: "unretrievable", code: "refused_by_source", reason: "the provider content destination was refused" });
}

export type ContentOperation = (input: { readonly source: string; readonly entityType: string; readonly file: DeferredFile; readonly dump: VendoredEntityDump; readonly config: Readonly<Record<string, unknown>> }) => Promise<HttpResponse>;
const CONTENT = new WeakMap<SourceSession, { readonly operation: ContentOperation; readonly validate: (input: Parameters<ContentOperation>[0]) => void }>();
export function attachVendoredContent(session: SourceSession, operation: ContentOperation, validate: (input: Parameters<ContentOperation>[0]) => void = contentRecipe): void { CONTENT.set(session, { operation, validate }); }
export function vendoredContentOf(session: SourceSession): ContentOperation | undefined { return CONTENT.get(session)?.operation; }
export function validateVendoredContent(session: SourceSession, input: Parameters<ContentOperation>[0]): void {
  const bound = CONTENT.get(session);
  if (!bound) throw new Error("the opted-in file extractor has no bound content operation");
  bound.validate(input);
}

function component(value: unknown): string {
  if (typeof value !== "string" || !value || Buffer.byteLength(value) > 2048 || /[\u0000-\u001f\u007f/\\?#]/.test(value)) throw new DeferredFileMalformed();
  return value;
}
function urlOf(value: string): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new DeferredFileMalformed(); }
  if (url.protocol !== "https:" || url.port || url.username || url.password || url.hash || isIP(url.hostname) || url.hostname === "localhost" || url.hostname.endsWith(".localhost")) throw new DeferredFileMalformed();
  return url;
}
const DRIVE_CLASSES: Readonly<Record<string, string>> = {
  onedrive: "OneDriveDriveItemEntity", word: "WordDocumentEntity", powerpoint: "PowerPointPresentationEntity", sharepoint: "SharePointDriveItemEntity",
};
export function contentRecipe(input: Parameters<ContentOperation>[0]): { readonly request: HttpRequest; readonly redirects: boolean } {
  const { source, entityType, file, dump } = input;
  if (file.content.kind === "inlineText") throw new DeferredFileMalformed();
  if (file.content.kind !== "providerRequest") throw new DeferredFileMalformed();
  const url = urlOf(file.content.url);
  const path = url.pathname;
  let redirects = false;
  let headers: Readonly<Record<string, string>> | undefined;
  let valid = false;
  if (source === "box" && entityType === "BoxFileEntity" && url.origin === "https://api.box.com") {
    valid = path === `/2.0/files/${encodeURIComponent(component(dump.file_id ?? dump.id))}/content` && !url.search; redirects = true;
  } else if (DRIVE_CLASSES[source] === entityType && url.origin === "https://graph.microsoft.com") {
    const id = component(String(dump.id));
    const drive = component(dump.drive_id);
    valid = (path === `/v1.0/drives/${encodeURIComponent(drive)}/items/${encodeURIComponent(id)}/content` || path === `/v1.0/me/drive/items/${encodeURIComponent(id)}/content`) && !url.search; redirects = true;
  } else if (source === "onenote" && entityType === "OneNotePageFileEntity" && url.origin === "https://graph.microsoft.com") {
    valid = path === `/v1.0/me/onenote/pages/${encodeURIComponent(component(String(dump.id)))}/content` && !url.search;
  } else if (source === "github" && entityType === "GitHubCodeFileEntity" && url.origin === "https://api.github.com") {
    const owner = component(dump.repo_owner), repo = component(dump.repo_name), sha = component(dump.commit_id);
    const match = /^\/repos\/([^/]+)\/([^/]+)\/contents\/(.+)$/.exec(path);
    valid = !!match && /^[0-9a-f]{40,64}$/i.test(sha) && url.searchParams.get("ref") === sha && url.searchParams.size === 1
      && decodeURIComponent(match[1]!) === owner && decodeURIComponent(match[2]!) === repo
      && match[3]!.split("/").map(decodeURIComponent).join("/") === dump.path_in_repo
      && input.config.repo_name === `${owner}/${repo}`;
    headers = { Accept: "application/vnd.github.raw+json" };
  } else if (source === "gitlab" && entityType === "GitLabCodeFileEntity" && url.origin === "https://gitlab.com") {
    const match = /^\/api\/v4\/projects\/([^/]+)\/repository\/files\/([^/]+)\/raw$/.exec(path);
    const ref = url.searchParams.get("ref");
    valid = !!match && !!ref && /^[0-9a-f]{40,64}$/i.test(ref) && ref === dump.commit_id && decodeURIComponent(match[2]!) === dump.path_in_repo && url.searchParams.size === 1 && /^[1-9]\d*$/.test(match[1]!) && match[1] === dump.project_id
      && (!input.config.project_id || input.config.project_id === dump.project_id);
  } else if (source === "bitbucket" && entityType === "BitbucketCodeFileEntity" && url.origin === "https://api.bitbucket.org") {
    const match = /^\/2\.0\/repositories\/([^/]+)\/([^/]+)\/src\/([0-9a-f]{40,64})\/(.+)$/.exec(path);
    valid = !!match && match[3] === dump.commit_id && decodeURIComponent(match[1]!) === dump.repo_owner && decodeURIComponent(match[2]!) === dump.repo_name && match[4]!.split("/").map(decodeURIComponent).join("/") === dump.path_in_repo && !url.search
      && input.config.workspace === dump.repo_owner && (!input.config.repo_slug || input.config.repo_slug === dump.repo_name);
  }
  if (!valid) throw new DeferredFileMalformed();
  return { request: { method: "GET", url: url.toString(), ...(headers ? { headers } : {}) }, redirects };
}
/** Capability values stay in this closure; even nested transport causes are discarded. */
export function createVendoredContent(input: {
  readonly signal: AbortSignal;
  readonly authenticated: (signal: AbortSignal) => HttpTransport;
  readonly unsigned: (url: URL, attributionUrl: string, signal: AbortSignal) => HttpTransport;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}): ContentOperation {
  return async (descriptor) => {
    const recipe = contentRecipe(descriptor);
    if (descriptor.source === "box" && (descriptor.dump.permissions as Record<string, unknown> | undefined)?.can_download === false) throw contentRefused();
    const lifetime = new AbortController();
    const timer = setTimeout(() => lifetime.abort(), 120_000).unref();
    const signal = AbortSignal.any([input.signal, lifetime.signal]);
    try {
      const end = Date.now() + 120_000;
      const authenticated = input.authenticated(signal);
      const sleep = input.sleep ?? ((ms, abort) => delay(ms, undefined, { signal: abort }));
      let reacquired = false, redirects = 0;
      let url = recipe.request.url, capability = false;
      const seen = new Set<string>();
      for (;;) {
        signal.throwIfAborted();
        let response: HttpResponse;
        for (let attempt = 0; ; attempt++) {
          try {
            const transport = capability ? input.unsigned(urlOf(url), recipe.request.url, signal) : authenticated;
            response = await transport.send({ ...(capability ? { method: "GET" as const, url } : recipe.request), timeoutMs: Math.max(1, Math.min(30_000, end - Date.now())) });
          } catch (error) {
            if (isSourceWorkStopped(error)) throw error;
            if (error instanceof HttpResponseError) response = error.response;
            else if (error instanceof ResponseTooLarge) throw error;
            else if (input.signal.aborted) throw input.signal.reason;
            else if (error instanceof DeferredFileMalformed) throw error;
          else if (error instanceof Error && error.name.startsWith("Budget")) throw error;
          else if (error instanceof Error && ["DestinationAddressRefused", "DestinationNotAllowed"].includes(error.name)) throw contentRefused();
            else throw new SourceReadAborted({ kind: "retry", reason: "the provider content request could not complete" });
          }
          if (!(response.status === 408 || response.status >= 500) || attempt >= 2) break;
          const retryAfter = retryAfterMsOf(response.headers["retry-after"], Date.now());
          if (retryAfter !== undefined && (retryAfter > MAX_WAITED_RETRY_AFTER_MS || retryAfter >= end - Date.now())) break;
          await sleep(retryAfter ?? Math.min(attempt === 0 ? 1000 : 4000, Math.max(1, end - Date.now())), signal);
        }
        if (response.status >= 300 && response.status < 400) {
          if (!recipe.redirects || ![301, 302, 303, 307, 308].includes(response.status) || ++redirects > 5) throw contentRefused();
          const location = response.headers.location;
          if (!location || Buffer.byteLength(location) > 8192) throw contentRefused();
          let next: URL;
          try { next = urlOf(new URL(location, url).toString()); } catch { throw contentRefused(); }
          if (seen.has(next.toString())) throw contentRefused();
          seen.add(next.toString()); url = next.toString(); capability = true; continue;
        }
        if (capability && [401, 403].includes(response.status) && !reacquired) {
          reacquired = true; url = recipe.request.url; capability = false; seen.clear(); continue;
        }
        // GitHub's raw Contents endpoint shares the metadata allocation, but its response never
        // reaches the worker ledger. Recognise its finite quota signal before per-file refusals.
        if (descriptor.source === "github" && !capability && response.status === 403 && response.headers["x-ratelimit-remaining"] === "0") {
          const now = Date.now();
          let wait = retryAfterMsOf(response.headers["retry-after"], now);
          if (wait !== undefined && !Number.isFinite(wait)) wait = undefined;
          const reset = response.headers["x-ratelimit-reset"];
          if (wait === undefined && reset !== undefined && /^\d{1,16}$/.test(reset)) wait = Number(reset) * 1000 - now;
          if (wait !== undefined && Number.isFinite(wait) && wait > 0) {
            throw new SourceReadAborted({ kind: "throttled", reason: "the GitHub allocation is exhausted", retryAfterMs: wait });
          }
        }
        const safeHeaders = Object.fromEntries(Object.entries(response.headers).filter(([key]) => ["content-type", "content-length", "retry-after"].includes(key.toLowerCase())));
        if (response.status >= 300) {
          const status = capability && response.status === 401 ? 403 : response.status;
          throw new HttpResponseError(recipe.request, toHttpResponse(status, safeHeaders, new Uint8Array()));
        }
        return toHttpResponse(response.status, safeHeaders, response.body);
      }
    } catch (error) {
      if (input.signal.aborted) throw input.signal.reason;
      if (lifetime.signal.aborted) throw new SourceReadAborted({ kind: "retry", reason: "the provider content operation exceeded its deadline" });
      throw error;
    } finally {
      clearTimeout(timer); lifetime.abort();
    }
  };
}
