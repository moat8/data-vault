import { connectReturnSearchSchema } from "@moat8/contract";
import { describe, expect, it } from "vitest";

const VAULT = "b2f1e1a4-0000-4000-8000-0000000000a1";

describe("the connect return's vault parameter", () => {

  it("reads a Vault id off the address", () => {
    expect(connectReturnSearchSchema.parse({ connect: "ok", vault: VAULT })).toMatchObject({ connect: "ok", vault: VAULT });
  });

  it("drops a vault that is not a uuid and keeps the rest", () => {
    expect(connectReturnSearchSchema.parse({ connect: "ok", vault: "home" })).toEqual({ connect: "ok", reason: undefined, vault: undefined });
  });

  it("falls back to nothing, vault included, for an address that is not an object", () => {
    expect(connectReturnSearchSchema.parse("garbage")).toEqual({ connect: undefined, reason: undefined, vault: undefined });
  });
});
