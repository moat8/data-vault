import { Controller, Delete, Get, HttpCode, Post, Req } from "@nestjs/common";
import { DASHBOARD_API_BASE_PATH } from "@moat8/contract";
import { requireSessionRequest } from "../../platform/http/principal.js";
import type { VaultSshPublicKey } from "./vault-ssh-keys.repository.js";
import { type EnsuredVaultSshKeysView, VaultSshKeyService, type VaultSshKeysView } from "./vault-ssh-key.service.js";

/**
 * **The Vault key routes**  — session cookie, same-origin, behind
 * the global guard and all three CSRF layers on the writes, in the Vault of the session.
 *
 * | Route | Answer | Step-up |
 * |---|---|---|
 * | `POST /api/dashboard/vault/ssh-key` | ensure: `200 { current, previous }` | never |
 * | `GET /api/dashboard/vault/ssh-key` | `200 { current, previous }`, each `null` when absent | never |
 * | `POST /api/dashboard/vault/ssh-key/regenerate` | `200 { current, previous }`; `409 previous_key_exists` | never |
 * | `DELETE /api/dashboard/vault/ssh-key/previous` | `204` | never |
 *
 * None is gated: nothing leaves — the answer is a public key — and retiring the old key is repaired by
 * installing the current line [`step-up.operations.ts`]. **Session principals only**: a Device has no
 * business with the key that logs us into a customer's bastion.
 *
 * `vault` in the path names no Vault: the Vault is the session's, as everywhere on this surface.
 */

/** One key on the wire, before the snake-case edge: `public_key`, `fingerprint`, `created_at`. */
interface SshKeyView {
  readonly publicKey: string;
  readonly fingerprint: string;
  readonly createdAt: string;
}

interface VaultSshKeysWire {
  readonly current: SshKeyView | null;
  readonly previous: SshKeyView | null;
}

/** Ensure's and regenerate's answer: `current` is never `null` after either. */
interface EnsuredVaultSshKeysWire extends VaultSshKeysWire {
  readonly current: SshKeyView;
}

function keyView(key: VaultSshPublicKey): SshKeyView {
  return { publicKey: key.publicKey, fingerprint: key.fingerprint, createdAt: key.createdAt.toISOString() };
}

function keysView(keys: VaultSshKeysView): VaultSshKeysWire {
  return {
    current: keys.current === null ? null : keyView(keys.current),
    previous: keys.previous === null ? null : keyView(keys.previous),
  };
}

function ensuredView(keys: EnsuredVaultSshKeysView): EnsuredVaultSshKeysWire {
  return { current: keyView(keys.current), previous: keys.previous === null ? null : keyView(keys.previous) };
}

@Controller(DASHBOARD_API_BASE_PATH)
export class VaultSshKeyController {
  readonly #keys: VaultSshKeyService;

  constructor(keys: VaultSshKeyService) {
    this.#keys = keys;
  }

  /** The panel's read. Makes no key. */
  @Get("vault/ssh-key")
  async read(@Req() request: object): Promise<VaultSshKeysWire> {
    const { scope } = requireSessionRequest(request);
    return keysView(await this.#keys.read(scope));
  }

  /**
   * **Ensure** — called when a connect form turns SSH on. `200`, not Nest's `201`: the second call
   * creates nothing, and the answer is the same either way.
   */
  @Post("vault/ssh-key")
  @HttpCode(200)
  async ensure(@Req() request: object): Promise<EnsuredVaultSshKeysWire> {
    const { scope } = requireSessionRequest(request);
    return ensuredView(await this.#keys.ensure(scope));
  }

  /** **Regenerate** — the old key stays as `previous` until it is retired. */
  @Post("vault/ssh-key/regenerate")
  @HttpCode(200)
  async regenerate(@Req() request: object): Promise<EnsuredVaultSshKeysWire> {
    const { scope } = requireSessionRequest(request);
    return ensuredView(await this.#keys.regenerate(scope));
  }

  /** **Retire the old key.** */
  @Delete("vault/ssh-key/previous")
  @HttpCode(204)
  async retire(@Req() request: object): Promise<void> {
    const { scope } = requireSessionRequest(request);
    await this.#keys.retirePrevious(scope);
  }
}
