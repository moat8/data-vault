import { Module } from "@nestjs/common";
import { ConfigService } from "../../platform/config/config.service.js";
import { IdentityModule } from "../identity/identity.module.js";
import { VaultModule } from "../vault/vault.module.js";
import { ConnectionLifecycleService } from "./connection-lifecycle.service.js";
import { AesGcmCredentialCipher, CREDENTIAL_CIPHER, type CredentialCipher } from "./credential-cipher.js";
import { CredentialStore } from "./credential-store.js";
import { HeldMessagesSweepService } from "./held-messages-sweep.service.js";
import { InstructionCatalogStore } from "./instruction-catalog.store.js";
import { OauthClientRegistry } from "./oauth-clients.js";
import { ReceivedContentStore } from "./received-content.store.js";
import { VaultSshKeyOpener } from "./vault-ssh-key-opener.js";
import { VaultSshKeyService } from "./vault-ssh-key.service.js";

/**
 * Custody, and the four-state lifecycle.
 *
 * A module *above* this one and
 * `IngestionModule`, because the connect path reads the plugin registry while the Source Runtime
 * reads this module, and one of the two arrows has to be the outer one. See that file.
 *
 * It imports `VaultModule` for `ReconciliationService`. It imports `IdentityModule` for `ReconnectNotices`, the email a
 * Connection's break sends its Account; `IdentityModule` imports nothing, so that arrow
 * cannot close a cycle.
 *
 * ## `CREDENTIAL_CIPHER` is bound here and nowhere else
 *
 * The one line in the codebase that knows which implementation seals a secret. Substituting KMS is
 * editing this factory.
 *
 * The key is passed as a **thunk**, so a boot with no `CREDENTIAL_ENCRYPTION_KEY` succeeds and the
 * first component that actually seals or opens a secret is what fails, naming the variable — the
 * same laziness `StorageModule` uses for the bucket, and for the same reason: all four entrypoints
 * share one module graph, and `/health` must answer without infrastructure. Outside development
 * `platform/config` has already refused a boot without the key. There is deliberately **no
 * development default**, because a default key is a key that ships.
 */
@Module({
  imports: [VaultModule, IdentityModule],
  providers: [
    {
      provide: CREDENTIAL_CIPHER,
      inject: [ConfigService],
      useFactory: (config: ConfigService): CredentialCipher =>
        new AesGcmCredentialCipher(() => config.config.credentialEncryptionKey),
    },
    CredentialStore,
    InstructionCatalogStore,
    // The store a push Source keeps what it receives in. Here for the
    // cipher's reason: its data key is sealed by the same custody as every Credential.
    ReceivedContentStore,
    ConnectionLifecycleService,
    // Which OAuth client authenticates against which provider. It belongs here rather
    // than in `modules/ingestion` for the same reason the cipher does: a client secret is a secret we
    // hold, and custody is this module's.
    OauthClientRegistry,
    // Cron's fourth chore, `AbandonedFlowsService`, is provided by `HousekeepingModule`:
    // its funnel event reads `SourceRegistry`, which this module cannot import [posthog-analytics spec].
    // Cron's seventh chore: held Telegram messages deleted
    // unread after three days. Here for the fourth chore's reason — the rule is about the store it
    // sweeps, which lives in this module.
    HeldMessagesSweepService,
    // A Vault's SSH key: here for the cipher's reason — its private half
    // is sealed by the same custody as every Credential. The opener is the one file that seals or opens
    // it; the service makes, rotates and retires keys through it.
    VaultSshKeyOpener,
    VaultSshKeyService,
  ],
  exports: [
    CREDENTIAL_CIPHER,
    CredentialStore,
    InstructionCatalogStore,
    // Exported for the two readers above this module: the Source Runtime opens it as the session's
    // received-content adapter, and the webhook receives through it.
    ReceivedContentStore,
    ConnectionLifecycleService,
    OauthClientRegistry,
    HeldMessagesSweepService,
    // The service for the key routes on `ConnectModule`; the opener for the tunnel opener the Source
    // Runtime builds per SQL session.
    VaultSshKeyOpener,
    VaultSshKeyService,
  ],
})
export class ConnectionsModule {}
