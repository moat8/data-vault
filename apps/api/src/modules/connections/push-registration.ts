import { z } from "zod";

/** Only sealed temporary registration data; parsed again after authenticated decryption. */
export const pushRegistrationPayloadSchema = z.object({
  operationId: z.string().uuid(),
  endpoint: z.url(),
  connectionId: z.string().uuid(),
  sourceType: z.string().min(1),
  config: z.record(z.string(), z.unknown()),
  typedName: z.string().nullable(),
  providerAccountId: z.string().min(1),
  credentialOwnerId: z.string().nullable(),
  credential: z.object({kind: z.enum(["oauth2-refresh", "oauth2-access-only", "apiKey", "session", "directConn", "telegramPairing"]), secret: z.string().min(1), expiresAt: z.iso.datetime().transform((value) => new Date(value)).optional()}),
  accountName: z.string().nullable(),
  nameEntersPath: z.union([z.literal(false), z.object({orElse: z.string()})]),
  notices: z.array(z.string()).optional(),
  secret: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  token: z.string().min(1),
});

export type PushRegistrationPayload = z.infer<typeof pushRegistrationPayloadSchema>;
