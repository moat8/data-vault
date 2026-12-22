import { z } from "zod";
import { isoTimestamp } from "./dashboard-primitives.js";

/**
 * **Pairing: linking the Owner's own account to a bot they connected, with a one-time link**.
 *
 * Telegram is the one Source with pairing today, and nothing here names it: the routes are
 * `…/connections/:id/pairing`, a Connection with nothing to pair answers `404` as an unknown id does, and
 * every word the panel shows is the plugin's, served on the catalog row ({@link sourcePairingWordsSchema}).
 *
 * ⚠ **No read ever returns a code.** The code exists in `POST`'s answer — inside the link, and nowhere
 * else — and the server keeps only its SHA-256, so a reload cannot show a spent one.
 */

/** The account a person proved they hold, as the panel names it. No id: nothing on the page acts on one. */
export const pairedAccountSchema = z.object({
  /** First and last name, as the person has them in the provider. */
  name: z.string().min(1),
  username: z.string().nullable(),
  /** When it was linked. A newer value is how the page sees that a link it showed was used. */
  paired_at: isoTimestamp,
});

export type PairedAccountWire = z.infer<typeof pairedAccountSchema>;

/**
 * `GET /api/dashboard/connections/:id/pairing` — the switch, the paired account or `null`, and the link
 * that adds the bot to a group without posting anything there. Never step-up gated, never a code.
 */
export const pairingStateResponseSchema = z.object({
  /**
   * The owner gate's switch, *Collect only groups I'm in* — off for new bots; switched by `PUT` with
   * `{gate_on}`, which is step-up gated in both directions and answers this same body.
   */
  gate_on: z.boolean(),
  paired_account: pairedAccountSchema.nullable(),
  add_to_group_url: z.url(),
});

export type PairingStateResponseWire = z.infer<typeof pairingStateResponseSchema>;

/**
 * Body of `PUT /api/dashboard/connections/:id/pairing` — **the switch, and nothing beside it**.
 * Step-up gated in both directions; no confirmation rides along — the warning before turning it off is
 * the page's, and the write destroys nothing. Answers {@link pairingStateResponseSchema}.
 */
export const setOwnerGateRequestSchema = z.strictObject({ gate_on: z.boolean() });

export type SetOwnerGateRequestWire = z.infer<typeof setOwnerGateRequestSchema>;

/**
 * `201` of `POST /api/dashboard/connections/:id/pairing` — **step-up gated**, `Cache-Control: no-store`,
 * and the only answer that carries a code: inside `link`, which works once, for fifteen minutes.
 * Minting again kills the previous link.
 */
export const createPairingLinkResponseSchema = z.object({
  link: z.url(),
  expires_at: isoTimestamp,
});

export type CreatePairingLinkResponseWire = z.infer<typeof createPairingLinkResponseSchema>;

/**
 * **The pairing panel's words, in the plugin's own voice — served on the catalog row as `pairing`, or
 * `null` for a Source with nothing to pair**. The page draws the panel only when this
 * is non-null, so adding pairing to a Source is zero edits to `apps/web`, and the web client never types
 * the provider's name.
 *
 * `linked` and `linked_without_username` are templates: the page puts the paired account's `name`,
 * `username` and the date it formats from `paired_at` where `{name}`, `{username}` and `{paired_at}`
 * stand, and picks the second when the account has no username.
 */
export const sourcePairingWordsSchema = z.object({
  /** What the panel says while no account is linked. */
  prompt: z.string().min(1),
  linked: z.string().min(1),
  linked_without_username: z.string().min(1),
  /** The button that mints the first link. */
  create_link: z.string().min(1),
  /** The same button once an account is linked: a new link replaces the pairing. */
  link_again: z.string().min(1),
  /** The label on the bot's add-to-group link. */
  add_to_group: z.string().min(1),
  /** The owner gate's switch, its label. */
  gate_switch: z.string().min(1),
  /** What turning the switch off does — the confirmation the page shows before it sends anything. */
  gate_off_warning: z.string().min(1),
  /** What turning the switch on does — shown once it is on. */
  gate_on_note: z.string().min(1),
  /** What the panel says beside its prompt while the switch is off. */
  linking_optional: z.string().min(1),
});

export type SourcePairingWordsWire = z.infer<typeof sourcePairingWordsSchema>;
