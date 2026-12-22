import { sourceInstructionsPreamble, type SourceInstructions } from "../../../vault/instructions.js";

export const googleCalendarInstructions: SourceInstructions = {
  directory: "google_calendar",
  render: () => `# Google Calendar

${sourceInstructionsPreamble}
Paths relative to each account Connection directory listed in the Vault index:
- \`<calendar-id>/YYYY/MM/<summary>__<calendar-id>~<series-id>.md\`: one series (or standalone event), with master and changed/cancelled occurrences. Id tokens may be sanitized.
The UTC month belongs to the master's start: active series may live in old years. Expand raw RRULE/RDATE/EXDATE/EXRULE using the stated time zone and exceptions; ordinary occurrences have no separate resource or file. A changed occurrence is rendered in full, not as a diff. The all-day end is exclusive; timed dates retain their stated offsets/time zone.
Front matter identifies calendar/series, title, start/end, recurrence and source URL when provided. Dates describe the event, not Sync. Withheld details and incomplete/hidden attendee lists are labelled. Attachment titles/links refer to remote files; their bytes are not held here. Conference join links are kept; dedicated PIN/access-code/passcode/password fields are omitted, while free text is copied.
`,
};
