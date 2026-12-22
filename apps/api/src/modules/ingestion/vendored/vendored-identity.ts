import { requireProviderObjectId, type ProviderObjectId } from "../provider-object-id.js";
import { VendoredEntityMalformed, vendoredStableId, type VendoredEntityDump } from "./vendored-entity.js";

export type VendoredIdentity = "box" | "graphDrive" | "sharepoint" | "onenote";

/** Canonical UTF-8 tuples: delimiters inside provider IDs cannot alias another ancestor tuple. */
export function vendoredTuple(prefix: "provider" | "sheet", components: readonly string[]): ProviderObjectId {
  const encoded = components.map((value) => {
    const bytes = Buffer.from(value, "utf8");
    if (bytes.toString("utf8") !== value || /[\u0000-\u001f\u007f]/.test(value)) throw new VendoredEntityMalformed("an identity component is not bounded UTF-8");
    return bytes.toString("base64url");
  });
  return requireProviderObjectId(`${prefix}:v1.${encoded.join(".")}`);
}

export function canonicalVendoredId(dump: VendoredEntityDump, kind: string, identity: VendoredIdentity): ProviderObjectId {
  const id = (field: string): string => { const value = dump[field]; const parsed = vendoredStableId(value); return typeof value === "string" ? value : parsed; };
  let parts: readonly string[];
  if (identity === "graphDrive") parts = kind === "drive" ? [id("id")] : [id("drive_id"), id("id")];
  else if (identity === "sharepoint") {
    if (kind === "site") parts = [id("id")];
    else if (kind === "drive") parts = [id("id")];
    else if (kind === "driveitem") parts = [id("drive_id"), id("id")];
    else if (kind === "list") parts = [id("site_id"), id("id")];
    else if (kind === "listitem") parts = [id("site_id"), id("list_id"), id("id")];
    else if (kind === "page") parts = [id("site_id"), id("id")];
    else throw new VendoredEntityMalformed("the SharePoint kind has no declared identity");
  } else parts = [id("entity_id")];
  return vendoredTuple("provider", [kind, ...parts]);
}
