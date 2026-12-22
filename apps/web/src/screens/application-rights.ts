import { copy } from "../copy.js";

export const applicationScopeCopy = {
  "connections:read": copy.oauthConsent.readSources,
  "devices:create": copy.oauthConsent.createDevices,
  "sources:execute": copy.oauthConsent.executeSources,
} as const;
