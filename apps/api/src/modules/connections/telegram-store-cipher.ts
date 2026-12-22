import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { lengthPrefixedAdditionalData } from "./credential-cipher.js";
import { StoreDecryptionError } from "./received-store.js";

/**
 * **How a Telegram store row is sealed: AES-256-GCM directly under the Connection's data key**.
 *
 * The data key is 32 random bytes, so it is key material already and no HKDF runs. The envelope is
 * the Credential's — `0x01 │ 12-byte nonce │ ciphertext │ 16-byte tag` — and the additional data is
 * the Credential's length-prefixed rule over a longer list of fields, so a sealed document is bound
 * to where it lives:
 *
 * | Row | Bound to |
 * |---|---|
 * | a message | the Connection, `telegram-message`, the chat id it arrived under, its message id |
 * | a group | the Connection, `telegram-group`, the group's id |
 * | the paired account | the Connection, `telegram-paired-account` |
 *
 * ⚠ A message is deliberately **not** bound to its group: a supergroup fold re-points a
 * group's messages with a plaintext update, never a re-seal.
 *
 * ⚠⚠ **Only `telegram-store.repository.ts` imports this file** — the one opener. It hands out opened
 * documents and never the key; `test/telegram-store-opener.test.ts` is the red build that keeps it so.
 * Why not the Credential cipher per row: under the future KMS envelope that is a network call per
 * message, which premise 8 made a condition.
 */

const FORMAT_VERSION = 0x01;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

/** Where a sealed row lives. Authenticated, never stored inside the envelope. */
export type StoreRowContext =
  | {
      readonly connectionId: string;
      readonly row: "telegram-message";
      readonly chatId: number;
      readonly messageId: number;
    }
  | { readonly connectionId: string; readonly row: "telegram-group"; readonly groupId: string }
  | { readonly connectionId: string; readonly row: "telegram-paired-account" };

/** The fields a row is bound to, in a fixed order per kind. */
export function storeRowAdditionalData(context: StoreRowContext): Buffer {
  switch (context.row) {
    case "telegram-message":
      return lengthPrefixedAdditionalData(FORMAT_VERSION, [
        context.connectionId,
        context.row,
        String(context.chatId),
        String(context.messageId),
      ]);
    case "telegram-group":
      return lengthPrefixedAdditionalData(FORMAT_VERSION, [context.connectionId, context.row, context.groupId]);
    case "telegram-paired-account":
      return lengthPrefixedAdditionalData(FORMAT_VERSION, [context.connectionId, context.row]);
    default: {
      const unhandled: never = context;
      return unhandled;
    }
  }
}

/** Seals one document. `key` is the opened data key, 32 bytes. */
export function sealStoreRow(key: Uint8Array, plaintext: string, context: StoreRowContext): Uint8Array {
  if (key.length !== KEY_BYTES) throw new StoreDecryptionError(context.connectionId);
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(storeRowAdditionalData(context));
  const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return new Uint8Array(Buffer.concat([Buffer.from([FORMAT_VERSION]), nonce, body, cipher.getAuthTag()]));
}

/** Opens one. Throws {@link StoreDecryptionError} for a wrong key, a wrong place or tampering. */
export function openStoreRow(key: Uint8Array, sealed: Uint8Array, context: StoreRowContext): string {
  if (key.length !== KEY_BYTES || sealed.length < 1 + NONCE_BYTES + TAG_BYTES || sealed[0] !== FORMAT_VERSION) {
    throw new StoreDecryptionError(context.connectionId);
  }
  const bytes = Buffer.from(sealed);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(1, 1 + NONCE_BYTES));
    decipher.setAAD(storeRowAdditionalData(context));
    decipher.setAuthTag(bytes.subarray(bytes.length - TAG_BYTES));
    return Buffer.concat([decipher.update(bytes.subarray(1 + NONCE_BYTES, bytes.length - TAG_BYTES)), decipher.final()]).toString(
      "utf8",
    );
  } catch {
    throw new StoreDecryptionError(context.connectionId);
  }
}
