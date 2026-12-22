import { Global, Module } from "@nestjs/common";
import { MetricsService } from "./metrics.service.js";

/** Global like ConfigModule: the instruments are injected wherever a mechanism is measured. */
@Global()
@Module({
  providers: [MetricsService],
  exports: [MetricsService],
})
export class MetricsModule {}
