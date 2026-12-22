import type { ClientKindWire } from "@moat8/contract";

/** Minimum client versions that report their kind and retry scope cleanup. */
export const VERIFIED_SCOPE_EDIT_BUILDS: Readonly<Record<ClientKindWire, {
  readonly production: string | null;
  readonly dev: string | null;
}>> = {
  cli: { production: null, dev: null },
  desktop: { production: null, dev: "0.1.7-dev.2120" },
};
