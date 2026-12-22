import { afterEach, expect, it, vi } from "vitest";
import { DashboardDevicesService } from "../src/modules/dashboard/dashboard-devices.service.js";
import { revokeDeviceSchema } from "../src/modules/dashboard/dashboard-devices.controller.js";
import { DevicesRepository } from "../src/modules/identity/devices.repository.js";
import type { DeviceRow } from "../src/modules/identity/devices.table.js";
import { DeviceCredentialsRepository, type DeviceCredential } from "../src/modules/identity/unscoped/device-credentials.repository.js";
import { DeviceTokenAuthenticator } from "../src/modules/identity/device-token.authenticator.js";
import type { DatabaseService } from "../src/platform/db/database.module.js";
import type { AnalyticsService } from "../src/platform/analytics/analytics.js";
import { readDeviceClientReport } from "../src/platform/http/principal.js";
import { vaultScopeForTest } from "../src/platform/db/scope/vault-scope.testing.js";

const scope = vaultScopeForTest();
const id = "01920000-0000-7000-8000-000000000001";
const at = new Date();
const database = {db: {transaction: async (work: (tx: unknown) => Promise<unknown>) => work({})}} as unknown as DatabaseService;
afterEach(() => vi.restoreAllMocks());

it("keeps an omitted body compatible and accepts only a boolean cleanup flag", () => {
  expect(revokeDeviceSchema.parse(undefined)).toEqual({});
  expect(revokeDeviceSchema.parse({deleteData: true})).toEqual({deleteData: true});
  expect(revokeDeviceSchema.safeParse({deleteData: "true"}).success).toBe(false);
});

it("requires an explicit capability report, with absent and malformed headers clearing it", () => {
  for (const value of [undefined, "true", "0", ["1"]]) {
    expect(readDeviceClientReport({headers: {"x-moat8-client-data-deletion": value}}).dataDeletionSupported).toBe(false);
  }
  expect(readDeviceClientReport({headers: {"x-moat8-client-data-deletion": "1"}}).dataDeletionSupported).toBe(true);
});

it("keeps ordinary revocation independent of cleanup compatibility", async () => {
  const revoke = vi.spyOn(DevicesRepository.prototype, "revoke").mockResolvedValue(true);
  const lock = vi.spyOn(DevicesRepository.prototype, "lockForDataDeletion");
  await new DashboardDevicesService(database).revokeDevice(scope, id, at);
  expect(revoke).toHaveBeenCalledWith(scope, id, at);
  expect(lock).not.toHaveBeenCalled();
});

it("rejects unsupported or foreign Devices without revoking them", async () => {
  const lock = vi.spyOn(DevicesRepository.prototype, "lockForDataDeletion").mockResolvedValue({dataDeletionSupported: false, revokedAt: null, dataDeletionRequestedAt: null} as DeviceRow);
  const revoke = vi.spyOn(DevicesRepository.prototype, "revoke");
  const service = new DashboardDevicesService(database);
  await expect(service.revokeDevice(scope, id, at, true)).rejects.toMatchObject({status: 409});
  lock.mockResolvedValue(undefined);
  await expect(service.revokeDevice(scope, id, at, true)).rejects.toMatchObject({status: 404});
  expect(revoke).not.toHaveBeenCalled();
});

it("records revocation and cleanup together and makes repeated requests idempotent", async () => {
  const lock = vi.spyOn(DevicesRepository.prototype, "lockForDataDeletion").mockResolvedValue({dataDeletionSupported: true, revokedAt: null, dataDeletionRequestedAt: null} as DeviceRow);
  const revoke = vi.spyOn(DevicesRepository.prototype, "revoke").mockResolvedValue(true);
  const service = new DashboardDevicesService(database);
  await service.revokeDevice(scope, id, at, true);
  expect(revoke).toHaveBeenCalledWith(scope, id, at, true);
  lock.mockResolvedValue({dataDeletionSupported: true, revokedAt: at, dataDeletionRequestedAt: at} as DeviceRow);
  await service.revokeDevice(scope, id, at, true);
  expect(revoke).toHaveBeenCalledTimes(1);
});

it("gives revoked capable tokens only the explicit cleanup refusal, never a principal", async () => {
  const find = vi.spyOn(DeviceCredentialsRepository.prototype, "findByTokenHash").mockResolvedValue({revokedAt: at, dataDeletionRequestedAt: at} as DeviceCredential);
  const authenticator = new DeviceTokenAuthenticator(database, {} as AnalyticsService);
  await expect(authenticator.authenticate("token", {clientName: null, platform: null, ip: null, dataDeletionSupported: true}))
    .rejects.toMatchObject({status: 401, response: {error: "device_cleanup_required"}});
  await expect(authenticator.authenticate("token")).resolves.toBeUndefined();
  find.mockResolvedValue({revokedAt: at, dataDeletionRequestedAt: null} as DeviceCredential);
  await expect(authenticator.authenticate("token", {clientName: null, platform: null, ip: null, dataDeletionSupported: true})).resolves.toBeUndefined();
});
