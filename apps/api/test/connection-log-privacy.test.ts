import "reflect-metadata";
import { Logger } from "@nestjs/common";
import { afterEach, expect, it, vi } from "vitest";
import { ConnectionLifecycleService } from "../src/modules/connections/connection-lifecycle.service.js";
import { TelegramWebhookService } from "../src/modules/connections/telegram-webhook.service.js";
import { PushEndpointsUnscopedRepository } from "../src/modules/connections/unscoped/push-endpoints.repository.js";
import { mintVaultScopeForResolvedPrincipal } from "../src/platform/db/scope/vault-scope.js";

const SECRET = "private-provider-content@example.test";
const VAULT = "00000000-0000-7000-8000-000000000001";
const CONNECTION = "00000000-0000-7000-8000-000000000002";
const owner = {vaultId: VAULT, connectionId: CONNECTION, sourceType: "telegram"};
afterEach(() => vi.restoreAllMocks());

it("marks reconnect and keeps internal row IDs without logging the Source-owned reason", async () => {
  const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
  const moved = {id: CONNECTION, state: "needs_reconnect", sourceType: "google_drive"};
  const db = {transaction: async () => moved, select: () => ({from: () => ({where: () => ({limit: async () => []})})})};
  const notices = {connectionNeedsReconnect: vi.fn().mockResolvedValue(undefined)};
  const lifecycle = new ConnectionLifecycleService({db} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, notices as never);
  const scope = mintVaultScopeForResolvedPrincipal({kind: "device-token", vaultId: VAULT});
  await expect(lifecycle.markNeedsReconnect(scope, CONNECTION, SECRET, false)).resolves.toBe(moved);
  expect(warn).toHaveBeenCalledExactlyOnceWith({operation: "connection_needs_reconnect", vault_id: VAULT, connection_id: CONNECTION, source_type: "google_drive"});
  expect(JSON.stringify(warn.mock.calls)).not.toContain(SECRET);
  expect(notices.connectionNeedsReconnect).toHaveBeenCalledOnce();
});

it.each(["lookup", "store"] as const)("Telegram %s failure does not print an error's provider-owned name/message", async stage => {
  const error = Object.assign(new Error(SECRET), {name: SECRET, code: "42703"});
  const lookup = vi.spyOn(PushEndpointsUnscopedRepository.prototype, "findBySecret");
  if (stage === "lookup") lookup.mockRejectedValue(error);
  else lookup.mockResolvedValue(owner);
  const logged = vi.spyOn(Logger.prototype, "error").mockImplementation(() => {});
  const metrics = {pushDelivery: vi.fn()};
  const database = {db: {transaction: async () => {throw error;}}};
  const service = new TelegramWebhookService(database as never, {list: () => []} as never, {} as never, metrics as never, {} as never);
  const body = Buffer.from(JSON.stringify({update_id: 1, message: {message_id: 1, date: 1_800_000_000, chat: {id: -12, type: "group", title: SECRET}, from: {id: 7, is_bot: false, first_name: SECRET}, text: SECRET}}));
  await expect(service.receive("a".repeat(43), body)).rejects.toMatchObject({status: 500});
  expect(logged).toHaveBeenCalledOnce();
  expect(logged.mock.calls[0]?.[0]).toMatchObject({operation: stage === "lookup" ? "telegram_secret_lookup_failed" : "telegram_delivery_store_failed", kind: "database", sqlstate: "42703"});
  expect(JSON.stringify(logged.mock.calls)).not.toContain(SECRET);
  expect(metrics.pushDelivery).toHaveBeenCalledWith("failed");
});

it("Telegram malformed-update diagnostics contain schema locations rather than incoming values or map keys", async () => {
  vi.spyOn(PushEndpointsUnscopedRepository.prototype, "findBySecret").mockResolvedValue(owner);
  const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
  const service = new TelegramWebhookService({db: {}} as never, {list: () => []} as never, {} as never, {pushDelivery: vi.fn()} as never, {} as never);
  const body = Buffer.from(JSON.stringify({update_id: 1, message: {message_id: SECRET, date: 1_800_000_000, chat: {id: SECRET, type: "group", [SECRET]: SECRET}, [SECRET]: SECRET}}));
  await expect(service.receive("a".repeat(43), body)).resolves.toBeNull();
  expect(warn).toHaveBeenCalledOnce();
  expect(warn.mock.calls[0]?.[0]).toContain("message.message_id invalid_type");
  expect(JSON.stringify(warn.mock.calls)).not.toContain(SECRET);
});
