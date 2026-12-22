import { Injectable } from "@nestjs/common";
import { ConfigService } from "../../platform/config/config.service.js";
import { DatabaseService } from "../../platform/db/database.module.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { ConnectionsRepository } from "../connections/connections.repository.js";
import { SlackArchiveRepository } from "../connections/slack-archive.repository.js";
import { ManifestFilesRepository } from "../vault/manifest-files.repository.js";
import type { ConnectionRow } from "../connections/connections.table.js";

// Bump with an OCR engine/model/recognition-policy output change, not with its socket pathname.
export const CONVERTER_OCR_REVISION = "tesseract-5.5.4-fast-eng-rus-sauvola-v1";

/** Lazy, transactional opt-in activation at an already admitted read, never at process boot. */
@Injectable()
export class OcrRevisionService {
  constructor(private readonly database: DatabaseService, private readonly config: ConfigService) {}

  async admit(scope: VaultScope, connection: ConnectionRow, at: Date): Promise<ConnectionRow> {
    const revision = this.config.config.converterOcrSocketPath ? CONVERTER_OCR_REVISION : null;
    if (connection.converterOcrRevision === revision) return connection;
    return this.database.db.transaction(async db => {
      const repository = new ConnectionsRepository(db);
      const live = await repository.lockIfLive(scope, connection.id, connection.connectedAt);
      if (!live) return connection; // The normal Runtime/landing episode checks refuse the stale subject.
      if (live.converterOcrRevision === revision) return live;
      if (revision === null) return repository.forgetOcrRevision(scope, live.id);
      // Conservative by Connection: includes converted documents, attachment owners and old refusals.
      // Clearing just no_text children would leave Gmail's quiet cursor and parent reuse intact.
      await new ManifestFilesRepository(db).invalidateConverterVersions(scope, live.id);
      if (live.sourceType === "slack") await new SlackArchiveRepository(db).invalidateConverterCoverage(scope, live.id, at);
      return repository.admitOcrRevision(scope, live.id, CONVERTER_OCR_REVISION);
    });
  }
}
