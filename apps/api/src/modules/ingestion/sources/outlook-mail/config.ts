import { z } from "zod";

/** **What an Outlook Mail Connection is configured with**. */

/** `manifest_files.source_type` and the registry's key. Unchanged by the promotion out of the fork. */
export const OUTLOOK_MAIL_SOURCE_TYPE = "outlook_mail";

/** The person's pick of mail folders by Graph id; empty is every readable folder, new ones included. */
export const outlookMailConfigSchema = z.object({ selection: z.array(z.string()).default([]) });

export type OutlookMailConfig = z.infer<typeof outlookMailConfigSchema>;
