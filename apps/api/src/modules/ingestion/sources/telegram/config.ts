import { z } from "zod";

/**
 * **The catalog key, and a Connection's configuration — which is empty, and says so**.
 *
 * `manifest_files.source_type` and `connections.source_type` hold the key; the registry is keyed on
 * it. It is not a path segment: the Vault tree's first segment is its own constant, written with the
 * paths.
 */
export const TELEGRAM_SOURCE_TYPE = "telegram";

/**
 * ⚠ **`{}`, and nothing else**. The connect form draws no fields from
 * it and the stored config is the empty object.
 *
 * - **No selection**: a bot cannot list the groups it is in, so there is no tree to pick from.
 * - **No horizon**: Telegram gives a bot no history, and the registry refuses a horizon beside a
 *   `pushOnly` enumeration anyway.
 * - **Not the owner-gate switch**: it lives on the bot's own row, written only by the step-up-gated
 *   pairing route, because a config save is not step-up gated and the switch decides
 *   whose groups may enter the Vault.
 * - **Never the token**, which the registry's boot tooth would refuse: it travels as the token
 *   route's sibling field and is sealed into the Credential.
 *
 * `strict`, so a config carrying anything is refused at the edge rather than stored and ignored.
 */
export const telegramConfigSchema = z.strictObject({});

export type TelegramConfig = z.infer<typeof telegramConfigSchema>;
