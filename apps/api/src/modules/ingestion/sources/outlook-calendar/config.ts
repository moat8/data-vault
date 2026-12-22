import { z } from "zod";

/** **What an Outlook Calendar Connection is configured with**. */

/** `manifest_files.source_type` and the registry's key. Unchanged by the promotion out of the fork. */
export const OUTLOOK_CALENDAR_SOURCE_TYPE = "outlook_calendar";

/** The person's pick of calendars by Graph id; empty is every calendar, new ones included. */
export const outlookCalendarConfigSchema = z.object({ selection: z.array(z.string()).default([]) });

export type OutlookCalendarConfig = z.infer<typeof outlookCalendarConfigSchema>;
