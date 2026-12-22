import { and, eq, inArray } from "drizzle-orm";
import type { DbExecutor } from "../../../platform/db/database.js";
import { connections } from "../connections.table.js";

/** Operator-only discovery; every mutation resolves a Vault and takes its scoped Connection lock. */
export class SlackArchiveAdoptionRepository {
  constructor(private readonly db: DbExecutor) {}

  async eligible() {
    return this.db.select({ connectionId: connections.id, vaultId: connections.vaultId }).from(connections)
      .where(and(eq(connections.sourceType, "slack"), inArray(connections.state, ["active", "needs_reconnect"])));
  }
}
