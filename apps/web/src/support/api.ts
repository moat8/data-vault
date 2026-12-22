import {
  ASSISTANT_PATH,
  openSupportRequestResponseSchema,
  supportRequestResponseSchema,
  supportRequestsResponseSchema,
  type OpenSupportRequestWire,
  type ReplyToSupportRequestWire,
} from "@moat8/contract";
import { z } from "zod";
import { get, mutate } from "../api/request.js";

/**
 * **Support requests, over the two wire-edge functions every other screen uses**. The assistant service answers them under `ASSISTANT_PATH`;
 * `get` and `mutate` fetch a path verbatim, so no third door is opened for them.
 */

const REQUESTS_PATH = `${ASSISTANT_PATH}/support/requests`;

export const supportEmail = (): string | undefined => import.meta.env.VITE_SUPPORT_EMAIL || undefined;

export const supportKeys = {
  list: ["support", "requests"] as const,
  request: (key: string) => ["support", "request", key] as const,
};

const requestPath = (key: string) => `${REQUESTS_PATH}/${encodeURIComponent(key)}`;

export const listSupportRequests = (signal?: AbortSignal) =>
  get({ path: REQUESTS_PATH, schema: supportRequestsResponseSchema, signal });

export const readSupportRequest = (key: string, signal?: AbortSignal) =>
  get({ path: requestPath(key), schema: supportRequestResponseSchema, signal });

export const openSupportRequest = (body: OpenSupportRequestWire) =>
  mutate({ method: "POST", path: REQUESTS_PATH, schema: openSupportRequestResponseSchema, body });

export function replyToSupportRequest(key: string, body: string) {
  const reply: ReplyToSupportRequestWire = { body };
  return mutate({ method: "POST", path: `${requestPath(key)}/messages`, schema: z.undefined(), body: reply });
}

