import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { authenticPaddleSignature } from "../src/modules/billing/billing.webhook.js";

const bytes = Buffer.from('{"event_type":"transaction.completed"}');
const secret = "local-only-platform-secret";
const now = 1_800_000_000_000;
const signature = (timestamp: number, key = secret) => `ts=${timestamp};h1=${createHmac("sha256", key).update(`${timestamp}:`).update(bytes).digest("hex")}`;

describe("Paddle exact-byte signature boundary", () => {
  it("accepts the matching rotated candidate and exact five-second clock limits", () => {
    const ts = now / 1000;
    const valid = signature(ts);
    expect(authenticPaddleSignature(bytes, `${valid};h1=${"0".repeat(64)}`, secret, now)).toBe(true);
    for (const offset of [-5000, 5000]) expect(authenticPaddleSignature(bytes, valid, secret, now + offset)).toBe(true);
    expect(authenticPaddleSignature(Buffer.concat([bytes, Buffer.from(" ")]), valid, secret, now)).toBe(false);
  });
  it.each([-5001, 5001])("rejects a stale or future signature at %i milliseconds", offset => {
    expect(authenticPaddleSignature(bytes, signature(now / 1000), secret, now + offset)).toBe(false);
  });
  it.each([undefined, "", "ts=1", "h1=bad", `ts=${now / 1000};ts=${now / 1000};h1=${"0".repeat(64)}`, `ts=${now / 1000};h1=aa`, `ts=${now / 1000};h1=${"0".repeat(64)};unexpected=secret`])("rejects malformed signature %s", header => {
    expect(authenticPaddleSignature(bytes, header, secret, now)).toBe(false);
  });
  it("refuses another environment or simulator lane's secret", () => {
    expect(authenticPaddleSignature(bytes, signature(now / 1000, "isolated-simulator-secret"), secret, now)).toBe(false);
  });
});
