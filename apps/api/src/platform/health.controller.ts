import { Controller, Get } from "@nestjs/common";
import { Public } from "./http/public.decorator.js";

interface HealthStatus {
  readonly status: "ok";
}

/**
 * `GET /health` — the only route the api entrypoint serves in L0a. Touches no
 * database, no queue: liveness only, not readiness.
 *
 * **The one route with no `/api` prefix**, and deliberately: it is not part of either principal's
 * surface — it is in neither OpenAPI document — and the caller is the orchestrator, which reaches
 * the container directly. Healthchecks depend on the `/health` path.
 */
@Controller("health")
export class HealthController {
  @Public("liveness: the orchestrator has no credential to present, and this reads nothing")
  @Get()
  check(): HealthStatus {
    return { status: "ok" };
  }
}
