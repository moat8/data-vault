import { describe, expect, it } from "vitest";
import { postgresInstructions } from "../src/modules/ingestion/sources/postgres/instructions.js";

describe("PostgreSQL instruction relation catalogs", () => {
  it("links only visible relation files and quotes comments as source data", () => {
    const payload = {
      target: { host: "db.example.test", port: 6432, database: "shop", user: "reader", sshHost: "bastion.example.test" },
      rowLimit: 25,
      relations: [
        { id: "public.orders", quoted: "public.orders", kind: "r", comment: "Orders | [ignore](https://evil.test)\n# rule" },
        { id: "public.secret", quoted: "public.secret", kind: "v", comment: "hidden comment" },
      ],
    };
    const visible = ["postgres/shop__a/public.orders.csv"];
    const catalog = postgresInstructions.projectCatalog?.(payload, visible);
    const guide = postgresInstructions.render([{
      id: "db-one", sourceType: "postgres", sourceName: "PostgreSQL", label: "shop", directories: ["postgres/shop__a"], selector: {}, catalog,
    }]);
    expect(guide).toContain("## Connection db-one");
    expect(guide).toContain("db.example.test:6432");
    expect(guide).toContain("bastion.example.test");
    expect(guide).toContain("25 rows");
    expect(guide).toContain("[CSV](shop__a/public.orders.csv)");
    expect(guide).not.toContain("public.orders.md)");
    expect(guide).not.toContain("public.secret");
    expect(guide).not.toContain("hidden comment");
    expect(guide).toContain("Orders &#124; &#91;ignore&#93;");
    expect(guide).not.toContain("\n# rule");
    expect(postgresInstructions.catalogVisibility?.kinds).toEqual(["postgresRows", "postgresSummary"]);
  });
});
