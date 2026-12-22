import { z } from "zod";

/**
 * **Enrollment and self-revocation, as `apps/api` serves them**.
 *
 * Two of the Device API's six calls live here. Both are strict: one spelling per field, no
 * `looseObject`, no `??` between two casings. That tolerance was correct while this package
 * described a server written elsewhere; against our own server in the same repository it would let
 * a wrong server pass silently instead of failing a test.
 */

/**
 * Body of `POST /api/device/redeem` — redeemed at the surface's root, **not** at a `devices/`
 * collection under it, and `device_name` is required.
 *
 * The Setup code is single-use, short-lived and *is* the credential: this is one of the three
 * unauthenticated writes. `device_name` is what a person sees in their Device list,
 * so a client that does not send one is refused at the door rather than producing an unnamed row.
 *
 * The prototype's `{platform, version}` are gone. They were never read, and the version that
 * matters travels in `x-moat8-client-version`, where the floor guard checks it.
 */
export const redeemRequestSchema = z.object({
  code: z.string().min(1).max(64),
  device_name: z.string().min(1).max(120),
});

export type RedeemRequestWire = z.infer<typeof redeemRequestSchema>;

/**
 * `200` response of `POST /api/device/redeem` — the show-once Device token and the Vault it is bound to.
 *
 * `{access_token, vault_id}`, and nothing else. This is the prototype's single camelCase leak
 * (`{accessToken, vault: {id}}`) corrected, and it is the reason this package used to carry two
 * spellings of one field. Both are required: a response missing either is not an
 * enrollment, and there is nothing to fall back to.
 */
export const redeemResponseSchema = z.object({
  access_token: z.string().min(1),
  vault_id: z.string().min(1),
});

export type RedeemResponseWire = z.infer<typeof redeemResponseSchema>;

/**
 * `200` response of `POST /api/device/revoke` — a Device revoking *itself*, with its own token. The subject is read from the credential presented, never
 * from a body, so there is no request schema to declare.
 */
export const revokeSelfResponseSchema = z.object({
  revoked: z.boolean(),
});

export type RevokeSelfResponseWire = z.infer<typeof revokeSelfResponseSchema>;
