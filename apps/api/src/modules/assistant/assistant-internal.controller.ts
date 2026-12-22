import { Controller, Get, Req } from "@nestjs/common";
import { DatabaseService } from "../../platform/db/database.module.js";
import { ApiError } from "../../platform/http/api-error.js";
import { requireAuthenticatedRequest } from "../../platform/http/principal.js";
import { sourceDisplayName } from "../dashboard/dashboard-connections.service.js";
import { SourceRegistry } from "../ingestion/source-registry.js";
import { AskerEmailRepository } from "./asker-email.repository.js";
import { AssistantStatusRepository } from "./assistant-status.repository.js";
import { type AssistantStatus, assistantStatus } from "./assistant-status.js";

/** The internal role's path. Outside `/api`, so the public router has no rule that could reach it. */
export const ASSISTANT_STATUS_PATH = "/internal/assistant/status";
export const ASSISTANT_IDENTITY_PATH = "/internal/assistant/identity";

/**
 * **One read: the asker's Sources and Devices, cut down**.
 * Two independent reads, not a snapshot: the labels in `sources` and each Device's `receives` are
 * resolved from the same `connections` array, so they cannot diverge; an id in a Device's scope that
 * the list does not hold is simply not named. Both services only read — `RefreshQueue.statesFor` and
 * `READ_PROGRESS.read` look at the queue, they put nothing on it.
 */
@Controller()
export class AssistantInternalController {
  readonly #database: DatabaseService;
  readonly #registry: SourceRegistry;

  constructor(database: DatabaseService, registry: SourceRegistry) {
    this.#database = database;
    this.#registry = registry;
  }

  @Get(ASSISTANT_STATUS_PATH)
  async status(@Req() request: object): Promise<AssistantStatus> {
    const { principal, scope } = requireAuthenticatedRequest(request);
    if (principal.kind !== "assistant-grant") throw new ApiError(401, "unauthorized", "Authentication required");
    const repository = new AssistantStatusRepository(this.#database.db);
    const [connections, devices] = await Promise.all([repository.connections(scope), repository.devices(scope)]);
    return assistantStatus(
      connections.map((row) => ({
        id: row.id,
        sourceName: sourceDisplayName(row.sourceType, this.#registry),
        state: row.state as "active" | "needs_reconnect",
        lastReadAt: row.lastReadAt?.toISOString() ?? null,
        lastReadFailedAt: row.lastReadFailedAt?.toISOString() ?? null,
      })),
      devices.map((row) => ({
        name: row.name,
        sources: row.sources,
        lastSeenAt: row.lastSeenAt?.toISOString() ?? null,
        revokedAt: row.revokedAt?.toISOString() ?? null,
      })),
    );
  }

  /**
   * **The asker's email, and nothing else**. The support desk
   * opens a Jira Service Management request on behalf of this address; it is the one place a mailbox
   * address leaves the Vault for the assistant, and it never reaches the model provider there.
   */
  @Get(ASSISTANT_IDENTITY_PATH)
  async identity(@Req() request: object): Promise<{ email: string }> {
    const { principal, scope } = requireAuthenticatedRequest(request);
    if (principal.kind !== "assistant-grant") throw new ApiError(401, "unauthorized", "Authentication required");
    const email = await new AskerEmailRepository(this.#database.db).email(scope);
    // A grant for a Vault that is gone: the caller did nothing it could fix.
    if (email === undefined) throw new ApiError(500, "internal_error", "Internal server error");
    return { email };
  }
}
