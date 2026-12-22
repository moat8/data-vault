import { describe, expect, it } from "vitest";
import { GraphAccountUnidentifiable, graphAccount } from "../src/modules/ingestion/sources/microsoft-graph/graph-auth.js";
import { fakeGraphSession } from "./support/fake-graph-session.js";

/** **`GET /me` names the account**. */

const me = (body: unknown) => fakeGraphSession(() => ({ status: 200, body }));

describe("graphAccount", () => {
  it("takes id and the first non-blank name", async () => {
    const { session, log } = me({ id: " abc-1 ", displayName: "  ", userPrincipalName: "ada@acme.test", mail: "ada@mail.test" });
    expect(await graphAccount(session)).toEqual({ account: "abc-1", credentialOwner: null, accountName: "ada@acme.test" });
    expect(log).toHaveLength(1);
    expect(log[0]?.url).toBe("https://graph.microsoft.com/v1.0/me");
  });

  it("a blank id is GraphAccountUnidentifiable", async () => {
    await expect(graphAccount(me({ id: "  ", displayName: "Ada" }).session)).rejects.toBeInstanceOf(GraphAccountUnidentifiable);
    await expect(graphAccount(me({ displayName: "Ada" }).session)).rejects.toBeInstanceOf(GraphAccountUnidentifiable);
  });

  it("a personal account with mail null still has a name", async () => {
    expect(await graphAccount(me({ id: "1", displayName: "Ada", mail: null, userPrincipalName: "ada@live.test" }).session)).toMatchObject({ accountName: "Ada" });
  });

  it("a name loses control characters and is at most 1024 long", async () => {
    const result = await graphAccount(me({ id: "1", displayName: `A\u0000d\na${"x".repeat(2000)}` }).session);
    expect(result.accountName).toHaveLength(1024);
    expect(result.accountName?.startsWith("Adax")).toBe(true);
  });
});
