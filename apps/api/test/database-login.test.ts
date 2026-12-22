import { describe, expect, it } from "vitest";
import { directConnDocumentFrom, editedDirectConnDocument } from "../src/modules/connections/database-login.js";
import { mintCertificateAuthority } from "./support/mint-certificate.js";

const login = { host: "db.customer.test", port: 5432, name: "warehouse", user: "reader", password: "secret", ssh: null };
const ca = mintCertificateAuthority("Customer Login CA").certificate;

describe("optional database CA", () => {
  it("accepts no CA on create and removes a stored CA on edit, in verify-full and verify-ca", () => {
    for (const mode of ["verify-full", "verify-ca"] as const) {
      const document = directConnDocumentFrom({ ...login, tls: { mode } });
      expect(document.tls, mode).toEqual({ mode });
      expect(editedDirectConnDocument({ ...document, tls: { mode, ca } }, { tls: { mode } }).tls, mode).toEqual({ mode });
      expect(directConnDocumentFrom({ ...login, tls: { mode, ca } }).tls, mode).toEqual({ mode, ca });
    }
  });

  it("still refuses an invalid supplied CA on create and edit, in verify-full and verify-ca", () => {
    for (const mode of ["verify-full", "verify-ca"] as const) {
      const document = directConnDocumentFrom({ ...login, tls: { mode } });
      expect(() => directConnDocumentFrom({ ...login, tls: { mode, ca: "invalid" } }), mode).toThrow("Request failed validation");
      expect(() => editedDirectConnDocument(document, { tls: { mode, ca: "invalid" } }), mode).toThrow("Request failed validation");
    }
  });
});
