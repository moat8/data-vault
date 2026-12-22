import { Injectable } from "@nestjs/common";
import type { AppConfig } from "./config.schema.js";
import { loadAppConfig } from "./load-config.js";

/**
 * The typed, validated environment. Validation runs once, in the
 * constructor, so a bad deploy fails at boot — the moment Nest instantiates this provider —
 * rather than at the first request that touches a missing value.
 */
@Injectable()
export class ConfigService {
  readonly config: AppConfig;

  constructor() {
    this.config = loadAppConfig();
  }
}
