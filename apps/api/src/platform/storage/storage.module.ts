import { Global, Injectable, Module } from "@nestjs/common";
import { ConfigService } from "../config/config.service.js";
import type { ObjectStorage } from "./object-storage.js";
import { S3ObjectStorage } from "./s3-object-storage.js";

/**
 * The bucket, wired into the Nest graph — `@Global()` for the same reason `DatabaseModule` is:
 * `platform/` is infrastructure the domain modules consume, never the reverse.
 *
 * **Construction is lazy, exactly as the database handle's is** [`db/database.module.ts`]. L0a's
 * criterion — `main.api.ts` answers `GET /health` with `200` and touches no infrastructure — has
 * to survive every layer that adds infrastructure, and all four entrypoints share one module
 * graph. So a boot with no bucket configured succeeds, and only a component that actually asks for
 * the store fails, with a message that names the missing variables.
 */
@Injectable()
export class ObjectStorageService {
  readonly #config: ConfigService;
  #storage: ObjectStorage | undefined;

  constructor(config: ConfigService) {
    this.#config = config;
  }

  get storage(): ObjectStorage {
    if (this.#storage) return this.#storage;
    const options = this.#config.config.objectStorage;
    if (!options) {
      throw new Error(
        "the object store is not configured, and something asked for it. Set " +
          "OBJECT_STORAGE_ENDPOINT, OBJECT_STORAGE_BUCKET, OBJECT_STORAGE_ACCESS_KEY_ID and " +
          "OBJECT_STORAGE_SECRET_ACCESS_KEY — see platform/config.",
      );
    }
    this.#storage = new S3ObjectStorage(options);
    return this.#storage;
  }
}

@Global()
@Module({
  providers: [ObjectStorageService],
  exports: [ObjectStorageService],
})
export class StorageModule {}
