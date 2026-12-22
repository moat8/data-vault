import { sourceInstructionsPreamble, type SourceInstructions } from "../../../vault/instructions.js";

/**
 * **What an agent is told about the Outlook Calendar folder**.
 */
export const outlookCalendarInstructions: SourceInstructions = {
  directory: "outlook_calendar",
  render: () => `# Outlook Calendar

${sourceInstructionsPreamble}
Paths relative to each \`<name>__<account-id>\` Connection directory listed in the Vault index:
- \`<calendar name>__<calendar-id-token>/YYYY/MM/<subject>__<id-token>.md\`: one recurring series (or single event) per file, with its changed and cancelled occurrences. YYYY/MM is the UTC month of the master's (or the event's) start, so an active series may live in an old year. A blank subject is named \`(no subject)\`. Filename tokens may be sanitized; use \`moat8_source_object_id\` to join files. A renamed calendar moves its folder on the next pass.
- Front matter: \`moat8_kind\`, \`moat8_source_type\`, \`moat8_source_object_id\`, \`moat8_account\`, \`moat8_calendar_id\`, \`moat8_calendar\`, \`moat8_title\`, \`moat8_source_url\`, \`moat8_ical_uid\`, \`moat8_recurring\`, \`moat8_all_day\`, \`moat8_starts_at\`, \`moat8_ends_at\`, \`moat8_time_zone\`. Dates describe the event, not Sync. Start and end times are UTC (an all-day event's are dates); the event's own time zone is named in \`moat8_time_zone\` and the time zone fact when Outlook gives one, and never for an all-day event.
- Then the title and a fact list (calendar, starts, ends, time zone, shows as, status, sensitivity, location, organiser, join link, created), and the sections that apply: \`## Description\`, \`## Attendees\` (name, address, response, required/optional), \`## Recurrence\` (the pattern and range exactly as Outlook states them: expand them using the stated time zone), \`## Changed occurrences\` (each in full, not as a diff, by its original start), \`## Cancelled occurrences\` (their dates). An occurrence in none of these follows the recurrence as is. The all-day end is exclusive. An HTML description is kept in a fenced \`html\` block.
- If the event has attachments, one line says so; their names and content are not saved. The online-meeting join link is kept; dedicated dial-in and conference fields are omitted, while the event's description is copied as written (it may contain meeting IDs and passcodes).
`,
};
