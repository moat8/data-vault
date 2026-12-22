import { QuotaSelectionService } from "../connections/quota-selection.service.js";
import { z } from "zod";
import { createZodDto } from "nestjs-zod";
import { AccountPlanService } from "../billing/access.service.js";
import { Body, Controller, Get, Header, HttpCode, Param, Post, Req } from "@nestjs/common";
import { DASHBOARD_API_BASE_PATH } from "@moat8/contract";
import { requireSessionRequest } from "../../platform/http/principal.js";
import {
  type DashboardConnection,
  type DashboardConnectionsScreen,
  DashboardConnectionsService,
} from "./dashboard-connections.service.js";

/**
 * **The Sources screen's routes**.
 *
 * | Route | Gating |
 * |---|---|
 * | `GET /api/dashboard/connections` | never — `read-connections` |
 * | `GET /api/dashboard/connections/:id` | never — `read-connection` |
 *
 * Disconnect used to be a third row here and is now `ConnectionsController`'s, one path with one
 * handler.
 *
 * None of that is decided here. [`step-up.operations.ts`](../identity/step-up.operations.ts) is the
 * only list and [`step-up.guard.ts`](../identity/step-up.guard.ts) the only reader. The table above is a reader's convenience and `test/step-up-operations.test.ts` is what makes
 * it true.
 *
 * **`{vaultId}` is in no path**. `:id` is not a tenant selector: it is looked up
 * *inside* the caller's `VaultScope`, so another Vault's Connection id is a `404` by the same code
 * path an unknown id is — and by the same code path a `disconnected` one is, because none of the
 * three has a card.
 *
 * **The handlers return camelCase** and `CamelCaseToSnakeCaseInterceptor` produces the `snake_case`
 * wire. They are deliberately *not* typed as `@moat8/contract`'s wire schemas — those
 * describe what leaves the edge, not what a handler returns. The agreement between the two is
 * asserted by parsing a real HTTP body with the schema, in
 * `test/integration/dashboard-reads.test.ts`.
 */
export const quotaSelectionBodySchema = z.strictObject({fingerprint: z.string().regex(/^[a-f0-9]{64}$/), selectedIds: z.array(z.uuid()).refine((ids) => new Set(ids).size === ids.length, "Connection IDs must be unique")});
class QuotaSelectionDto extends createZodDto(quotaSelectionBodySchema) {}

@Controller(DASHBOARD_API_BASE_PATH)
export class DashboardConnectionsController {
  readonly #connections: DashboardConnectionsService;

  constructor(connections: DashboardConnectionsService, private readonly plans: AccountPlanService, private readonly selection: QuotaSelectionService) {
    this.#connections = connections;
  }

  /** The whole `/` screen in one call — §1.3's ranked line and §1.1's cards. */
  @Get("connections")
  async list(@Req() request: object): Promise<DashboardConnectionsScreen & {plan: Awaited<ReturnType<AccountPlanService["summary"]>>}> {
    const { scope, session } = requireSessionRequest(request);
    const [screen, plan] = await Promise.all([this.#connections.screen(scope, new Date()), this.plans.summary(session.accountId)]);
    return {...screen, plan};
  }

  @Get("connections/quota-selection")
  @Header("Cache-Control", "no-store")
  async quotaSelection(@Req() request: object) {
    const {session} = requireSessionRequest(request);
    return this.selection.read(session.accountId);
  }

  @Post("connections/quota-selection")
  @Header("Cache-Control", "no-store")
  @HttpCode(200)
  async confirmQuotaSelection(@Req() request: object, @Body() body: QuotaSelectionDto) {
    const {session} = requireSessionRequest(request);
    return this.selection.confirm(session.accountId, body);
  }

  /** One Connection. Its config schema is pass 2's and is absent. */
  @Get("connections/:id")
  async read(@Req() request: object, @Param("id") id: string): Promise<{ connection: DashboardConnection }> {
    const { scope } = requireSessionRequest(request);
    return { connection: await this.#connections.connection(scope, id) };
  }

  // **Disconnect is not here**. Both efforts built one, and
  // the collapse kept `ConnectionsController.disconnect` — the one that also answers what became of
  // the grant at the provider. Its body schema went with it; the deletion underneath was always the
  // same `ConnectionLifecycleService.disconnect`.
}
