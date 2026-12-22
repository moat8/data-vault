import { type AnalyticsPlatform, analyticsAppVersionSchema, analyticsPlatformSchema } from "@moat8/contract";

/**
 * **What a Device's self-reported headers may say to analytics**  — its platform and
 * its version, and nothing from the name it reports: that name is `"<hostname> · CLI"`, and a
 * hostname is very often a person's name.
 */

/** `process.platform` as the client reports it, folded onto the three platforms we ship for. */
export function platformFrom(platform: string | null | undefined): AnalyticsPlatform {
  return analyticsPlatformSchema.catch("other").parse(platform);
}

/**
 * The client's version when it is a version, and nothing otherwise. The header is the client's own
 * text, and an event whose `app_version` did not parse would be dropped whole — so a malformed
 * header costs the property, not the event.
 */
export function appVersionFrom(version: string | null | undefined): string | undefined {
  return version != null && analyticsAppVersionSchema.safeParse(version).success ? version : undefined;
}
