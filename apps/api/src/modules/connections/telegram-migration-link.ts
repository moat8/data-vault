/**
 * ⚠⚠ **What a migration link does, as a plan**.
 *
 * A basic group converted to a supergroup gets a new chat id. Either service message — the old chat's
 * `migrate_to_chat_id`, the new chat's `migrate_from_chat_id` — or a per-group call answered with a
 * migration id links the two, **in any order, and any number of times**. The link's one repository
 * method reads which group each id names, under the bot row's update lock (the link serialiser, so no
 * two link writers run at once), and this answers what it does:
 *
 * | Old id's group (`o`) | New id's group (`n`) | Plan |
 * |---|---|---|
 * | none | none | `create` — the group keyed by the old id, the new id attached |
 * | set | none | `attachNew` — the new id attached to `o` |
 * | none | set | `attachOld` — the old id attached to `n`, which keeps its key; its wait ends |
 * | the same group | | `none` — a retry, or the pair's second message |
 * | different groups | | `fold` when `n` never rendered (no unheld row) — else `split` |
 *
 * And one guard: **a group holds at most one supergroup id** — Telegram converts a group once, and it
 * keeps *the current chat id* well defined — so a link that would give `o` a second one is `ignore`d.
 *
 * Pure, and in Connections beside the repository that carries it out: the plan is the store's own rule.
 */

export type LinkPlan = "create" | "attachNew" | "attachOld" | "none" | "fold" | "split" | "ignore";

export function planLink(input: {
  /** The group the old chat id names, or `null`. */
  readonly o: string | null;
  /** The group the new chat id names, or `null`. */
  readonly n: string | null;
  /** Whether `n` has a row a day file renders — *never rendered* is *no unheld row*. */
  readonly nHasUnheld: boolean;
  /** Whether `o` already has a supergroup id other than the new one. */
  readonly oHasAnotherSupergroup: boolean;
}): LinkPlan {
  const { o, n } = input;
  if (o !== null && o === n) return "none";
  if (o !== null && input.oHasAnotherSupergroup) return "ignore";
  if (o === null) return n === null ? "create" : "attachOld";
  if (n === null) return "attachNew";
  return input.nHasUnheld ? "split" : "fold";
}
