import { beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { PaddleClient, PaddleUnavailable } from "../src/modules/billing/paddle.js";
import { parseConfig } from "../src/platform/config/config.schema.js";
import { DatabaseService } from "../src/platform/db/database.module.js";
import { MetricsService } from "../src/platform/metrics/metrics.service.js";

let client: PaddleClient;
const item = z.object({ id: z.string() });
beforeEach(() => {
  const base = parseConfig({BILLING_ENABLED: "true"});
  const config = { config: { ...base, billing: { ...base.billing, environment: "sandbox" as const } } };
  client = new PaddleClient(config, new DatabaseService(config), new MetricsService(config));
});

it.each([{ data: [] }, { data: [{ id: "subscription" }] }])("accepts a terminal Paddle page with a next URL: %j", async ({ data }) => {
  const request = vi.spyOn(client, "request").mockResolvedValue({
    data, meta: { pagination: { has_more: false, next: "https://sandbox-api.paddle.com/subscriptions" } },
  });
  await expect(client.list("/subscriptions", item)).resolves.toEqual(data);
  expect(request).toHaveBeenCalledExactlyOnceWith("GET", "/subscriptions");
});

it("follows next only while more pages exist", async () => {
  const request = vi.spyOn(client, "request")
    .mockResolvedValueOnce({ data: [{ id: "one" }], meta: { pagination: { has_more: true, next: "https://sandbox-api.paddle.com/subscriptions?after=one" } } })
    .mockResolvedValueOnce({ data: [{ id: "two" }], meta: { pagination: { has_more: false, next: "https://sandbox-api.paddle.com/subscriptions?after=two" } } });
  await expect(client.list("/subscriptions", item)).resolves.toEqual([{ id: "one" }, { id: "two" }]);
  expect(request).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenLastCalledWith("GET", "/subscriptions?after=one");
});

it.each([null, "https://other.example/subscriptions"])("refuses an unusable next page when has_more is true: %s", async (next) => {
  const request = vi.spyOn(client, "request").mockResolvedValue({ data: [], meta: { pagination: { has_more: true, next } } });
  await expect(client.list("/subscriptions", item)).rejects.toBeInstanceOf(PaddleUnavailable);
  expect(request).toHaveBeenCalledTimes(1);
});
