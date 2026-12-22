import type { OauthClientDeclaration } from "../../auth-kind.js";

/** Official v8 SDK DC constants, pinned by remaining-sources tenant-auth-contract.md. */
export const ZOHO_OAUTH_REGIONS: NonNullable<OauthClientDeclaration["regionOrigins"]> = Object.fromEntries([
  ["us", "accounts.zoho.com", "com"], ["eu", "accounts.zoho.eu", "eu"],
  ["in", "accounts.zoho.in", "in"], ["au", "accounts.zoho.com.au", "com.au"],
  ["cn", "accounts.zoho.com.cn", "com.cn"], ["jp", "accounts.zoho.jp", "jp"],
  ["ca", "accounts.zohocloud.ca", "ca"], ["sa", "accounts.zoho.sa", "sa"],
].map(([region, accounts, apiSuffix]) => [region, {
  authorizationEndpoint: `https://${region === "cn" ? "accounts.zoho.com.cn" : "accounts.zoho.com"}/oauth/v2/auth`,
  tokenEndpoint: `https://${accounts}/oauth/v2/token`,
  accountsServer: `https://${accounts}`,
  callbackLocation: region,
  apiOrigins: { production: `https://www.zohoapis.${apiSuffix}`, sandbox: `https://sandbox.zohoapis.${apiSuffix}`,
    developer: `https://developer.zohoapis.${apiSuffix}` },
}]));
