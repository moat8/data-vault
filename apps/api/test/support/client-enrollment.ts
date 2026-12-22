import path from "node:path";
import {
  SyncSupervisor, addVault, createInstallConfig, readClaim, saveInstallConfig,
  type ClientInfo, type VaultBackendFactory,
} from "@moat8/client-core";

/** Real enrollment lifecycle, with a recording SecretStore and temp install config. */
export async function enrollTestVault(
  factory: VaultBackendFactory,
  input: { setupCode: string; client: ClientInfo; localPath: string; baseUrl: string },
) {
  const secrets = new Map<string, string>();
  let config = createInstallConfig({ clientName: input.client.name, baseUrl: input.baseUrl, installId: input.client.id });
  const supervisor = new SyncSupervisor();
  const connection = await supervisor.enroll(factory, { ...input, label: "personal" }, {
    secrets: {
      get: async ref => secrets.get(ref) ?? null,
      set: async (ref, token) => { secrets.set(ref, token); },
      delete: async ref => { secrets.delete(ref); },
    },
    current: () => config.vaults,
    save: async vault => {
      config = addVault(config, vault);
      await saveInstallConfig(path.join(input.localPath, ".moat8", "test-install.json"), config);
    },
  });
  await supervisor.stop();
  return { ...connection, deviceToken: secrets.get(connection.tokenRef)!, claim: readClaim(connection.localPath)! };
}
