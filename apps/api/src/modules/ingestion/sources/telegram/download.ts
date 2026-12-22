import type { SourceSession } from "../../source-session.js";
import { HttpResponseError, ResponseTooLarge } from "../../transport.js";
import { validatedTelegramFilePath } from "../../telegram-file-path.js";
import { BotApiError, callBotApi, type TelegramEndpoints } from "./telegram-api.js";

export const TELEGRAM_ATTACHMENT_MAX_BYTES = 20 * 1024 * 1024;

export class TelegramAttachmentPending extends Error {
  constructor() { super("Telegram attachment is temporarily unavailable"); }
}
export class TelegramAttachmentTooLarge extends Error {
  constructor() { super("Telegram attachment exceeds the 20 MiB download limit"); }
}

function checkedSize(size: unknown): void {
  if (size === undefined) return;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) throw new TelegramAttachmentPending();
  if (size > TELEGRAM_ATTACHMENT_MAX_BYTES) throw new TelegramAttachmentTooLarge();
}

/** One attempt has one fresh getFile and one binary GET; errors never quote download handles. */
export async function downloadTelegramAttachment(
  session: SourceSession, endpoints: TelegramEndpoints,
  descriptor: { readonly file_id: string; readonly file_unique_id: string; readonly file_size?: number },
): Promise<{ readonly bytes: Uint8Array; readonly mime?: string }> {
  checkedSize(descriptor.file_size);
  try {
    const file = await callBotApi<unknown>(session, endpoints, "getFile", { file_id: descriptor.file_id });
    if (!file || typeof file !== "object" || Array.isArray(file)) throw new TelegramAttachmentPending();
    const result = file as Record<string, unknown>;
    if (typeof result.file_id !== "string" || !result.file_id || Buffer.byteLength(result.file_id) > 1024 || result.file_unique_id !== descriptor.file_unique_id) throw new TelegramAttachmentPending();
    checkedSize(result.file_size);
    const path = validatedTelegramFilePath(result.file_path);
    const response = await session.http().send({ method: "GET", url: `${endpoints.botApiBaseUrl}/file/${path}` });
    session.signal.throwIfAborted();
    checkedSize(response.body.byteLength);
    return { bytes: response.body, mime: response.headers["content-type"] };
  } catch (error) {
    if (session.signal.aborted) throw session.signal.reason;
    if (error instanceof TelegramAttachmentTooLarge || error instanceof ResponseTooLarge) throw new TelegramAttachmentTooLarge();
    if (error instanceof BotApiError) throw new BotApiError({ method: "getFile", status: error.status,
      description: "attachment request refused", ...(error.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: error.retryAfterSeconds }) });
    if (error instanceof HttpResponseError) {
      const seconds = Number(error.response.headers["retry-after"]);
      throw new BotApiError({ method: "downloadFile", status: error.response.status, description: "attachment request refused",
        ...(Number.isFinite(seconds) && seconds > 0 ? { retryAfterSeconds: seconds } : {}) });
    }
    throw new TelegramAttachmentPending();
  }
}
