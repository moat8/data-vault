import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { StoreDecryptionError } from "../src/modules/connections/received-store.js";
import { type StoreRowContext, openStoreRow, sealStoreRow } from "../src/modules/connections/telegram-store-cipher.js";
import { newUuidV7 } from "../src/platform/db/uuid.js";

/**
 * ⚠⚠ **The Telegram store has one opener**.
 *
 * Every word a group received is sealed under its Connection's data key, and exactly one file may open
 * a sealed row or unwrap that key: `modules/connections/telegram-store.repository.ts`. It hands out
 * opened documents, never the key. This file is the red build that keeps the rule a fact rather than
 * a habit — the same kind of rule `source-credential.test.ts` holds over the Credential's doors — and
 * the property that makes a sealed row worth keeping: it opens only where it was sealed.
 */

const SRC = fileURLToPath(new URL("../src", import.meta.url));
const OPENER = "modules/connections/telegram-store.repository.ts";

function sourceFiles(): { readonly path: string; readonly text: string }[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts")) found.push(full);
    }
  };
  walk(SRC);
  return found.sort().map((file) => ({
    path: relative(SRC, file).replaceAll("\\", "/"),
    // Comments stripped: a docblock may name the file or the purpose; only code may use them.
    text: readFileSync(file, "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, ""),
  }));
}

const FILES = sourceFiles();

describe("the Telegram store's one opener", () => {
  it("is the only file under src/ that imports the row cipher", () => {
    const importers = FILES.filter((file) => /from "[^"]*\/telegram-store-cipher\.js"/.test(file.text)).map(
      (file) => file.path,
    );
    expect(importers).toEqual([OPENER]);
  });
});

describe("a sealed row opens only where it was sealed", () => {
  const key = new Uint8Array(randomBytes(32));
  const connectionId = newUuidV7();
  const message: StoreRowContext = { connectionId, row: "telegram-message", chatId: -1_001_234_567_890, messageId: 4104 };
  const sealed = sealStoreRow(key, '{"v":1,"text":"Morning"}', message);

  it("opens under its own key and place", () => {
    expect(openStoreRow(key, sealed, message)).toBe('{"v":1,"text":"Morning"}');
  });

  it("fails, with one detail-free error, anywhere else", () => {
    const elsewhere: readonly [string, Uint8Array, StoreRowContext][] = [
      ["another chat", key, { ...message, chatId: -1_009_999_999_999 }],
      ["another message", key, { ...message, messageId: 4105 }],
      ["another Connection", key, { ...message, connectionId: newUuidV7() }],
      ["a group's place", key, { connectionId, row: "telegram-group", groupId: newUuidV7() }],
      ["the paired account's place", key, { connectionId, row: "telegram-paired-account" }],
      ["another Connection's key", new Uint8Array(randomBytes(32)), message],
    ];
    for (const [where, otherKey, context] of elsewhere) {
      expect(() => openStoreRow(otherKey, sealed, context), where).toThrow(StoreDecryptionError);
    }
    const tampered = new Uint8Array(sealed);
    tampered[20] = (tampered[20] ?? 0) ^ 0xff;
    expect(() => openStoreRow(key, tampered, message)).toThrow(StoreDecryptionError);
    try {
      openStoreRow(key, tampered, message);
    } catch (error) {
      expect((error as Error).message).toBe(`the stored archive of connection ${connectionId} could not be opened`);
    }
  });

  it("never seals the same document to the same bytes twice", () => {
    expect(Buffer.from(sealStoreRow(key, "same", message)).equals(Buffer.from(sealStoreRow(key, "same", message)))).toBe(
      false,
    );
  });
});
