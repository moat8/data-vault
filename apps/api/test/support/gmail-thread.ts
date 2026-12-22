import type { GmailMessageRaw, GmailThreadRaw } from "../../src/modules/ingestion/sources/gmail/raw.js";

/**
 * **`Entity.raw` for a Gmail thread, built by hand** — the Normalizer's and the path scheme's input,
 * with no Extractor and no provider in the way.
 *
 * Given the same rendered message set, the same bytes and the same path. Driving that
 * through a live fake would be testing the Extractor's aggregates as well, and a failure would not say
 * which half moved. `fake-gmail.ts` is where the wire is proved; this is where the file is.
 *
 * ⚠ **`receivedAt` and `lastMessageAt` default to the `min` and `max` of whatever messages are
 * given**, which is what the Extractor computes [`raw.ts`]. A fixture that let them drift from its own
 * messages would let a Normalizer read the wrong field and still pass — and both are rendered *and*
 * bucketed on, so the drift would be invisible in the file and visible only in the path. Overriding
 * them explicitly is still allowed, because a test about the `min` needs to pin it.
 */

const DEFAULT_INTERNAL_DATE = new Date("2026-06-02T09:14:07.000Z");

export function aGmailMessage(overrides: Partial<GmailMessageRaw> = {}): GmailMessageRaw {
  return {
    messageId: "msg-1",
    internalDate: DEFAULT_INTERNAL_DATE,
    from: "Bob Chen <bob@acme.example>",
    to: "alice@example.com",
    cc: undefined,
    subject: "Q3 renewal — Acme",
    body: { kind: "text", text: "Hi Alice — the renewal quote is attached." },
    attachments: [],
    /** Present because a real message carries it, and read by nothing this side of the Extractor. */
    labelIds: ["INBOX"],
    ...overrides,
  };
}

export function aGmailThread(overrides: Partial<GmailThreadRaw> = {}): GmailThreadRaw {
  const messages = overrides.messages ?? [aGmailMessage({})];
  // A message-less thread is not a thing the corpus law produces; it is constructible
  // here only so a test can prove the Normalizer answers the degenerate case instead of throwing.
  const stamps = messages.length === 0 ? [DEFAULT_INTERNAL_DATE.getTime()] : messages.map((m) => m.internalDate.getTime());

  return {
    threadId: "1839a2f0c4b5d6e7",
    contentWithheld: undefined,
    mailbox: "alice@example.com",
    receivedAt: new Date(Math.min(...stamps)),
    lastMessageAt: new Date(Math.max(...stamps)),
    subject: messages[0]?.subject ?? "Q3 renewal — Acme",
    ...overrides,
    messages,
  };
}
