import { Injectable } from "@nestjs/common";
import { DatabaseService } from "../../platform/db/database.module.js";
import { HELD_MESSAGES_EXPIRE_AFTER_MS } from "./telegram-store.table.js";
import { HeldMessagesSweepRepository } from "./unscoped/held-messages-sweep.repository.js";

/**
 * **Held messages expire after three days** — cron's seventh chore.
 *
 * A Telegram group with no verdict yet has its messages **held**: stored sealed, never rendered,
 * released when the group is admitted and deleted when it is refused. A group that is
 * never judged — nobody links an account, a check keeps failing — would keep them for ever; this is
 * what keeps the promise the group list makes (*kept, unread, for up to 3 days*). It is a provider of
 * this module, as `AbandonedFlowsService` is, because the rule is about the store it lives beside;
 * `HousekeepingModule` imports this one to run it.
 *
 * **The shape**: one pick of up to `limit` expired held rows, oldest first, then **one short
 * transaction per group** — so one group's lock is never held while another's rows are deleted, and a
 * delivery waits on at most one group's delete. The rest of an over-full backlog goes at the next run.
 * It makes **no Telegram call** and renders nothing. What it logs and counts is the housekeeping
 * service's: the job's name and how many rows, never an id or a title.
 */
@Injectable()
export class HeldMessagesSweepService {
  readonly #database: DatabaseService;

  constructor(database: DatabaseService) {
    this.#database = database;
  }

  /**
   * Answers how many held rows were deleted. Zero is the healthy steady state.
   *
   * ⚠ The cutoff is `now` less {@link HELD_MESSAGES_EXPIRE_AFTER_MS}, and a group that lost rows is
   * stamped with **`now` itself — when the sweep ran, not the cutoff**: the group list serves the stamp
   * less the same constant as *Messages from before …*, so stamping the cutoff would date it
   * 144 hours back.
   */
  async sweep(now: Date, options: { readonly limit: number }): Promise<number> {
    const before = new Date(now.getTime() - HELD_MESSAGES_EXPIRE_AFTER_MS);
    const groups = await new HeldMessagesSweepRepository(this.#database.db).expired(before, options.limit);

    let collected = 0;
    for (const group of groups) {
      collected += await this.#database.db.transaction((tx) =>
        new HeldMessagesSweepRepository(tx).discard(group, before, now),
      );
    }
    return collected;
  }
}
