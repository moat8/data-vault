import { type DynamicModule, Global, Module, type Type } from "@nestjs/common";
import { ANALYTICS_OBJECTIONS, type AnalyticsObjections, AnalyticsService } from "./analytics.js";

/**
 * Global like `MetricsModule`: a fact is reported wherever it becomes true.
 *
 * `forRoot` takes the objection check  from the composition root,
 * the way `bindSessionAuthenticator` does for the guard: the implementation reads `accounts`, which
 * lives in `modules/identity`, and `platform/` may not import `modules/`.
 */
@Global()
@Module({})
export class AnalyticsModule {
  static forRoot(objections: Type<AnalyticsObjections>): DynamicModule {
    return {
      module: AnalyticsModule,
      global: true,
      providers: [AnalyticsService, { provide: ANALYTICS_OBJECTIONS, useClass: objections }],
      exports: [AnalyticsService],
    };
  }
}
