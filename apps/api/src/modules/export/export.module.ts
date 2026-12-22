import { Module } from "@nestjs/common";
import { Exporter } from "./exporter.js";

/**
 * The shared core that turns Entities into files.
 *
 * One provider and no controllers. It holds no registry and no per-Source knowledge: the Normalizer
 * arrives as an argument, which is what stops this module from becoming the `exporter.js` switch it
 * replaces.
 */
@Module({
  providers: [Exporter],
  exports: [Exporter],
})
export class ExportModule {}
