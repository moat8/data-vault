import { describe, expect, it } from "vitest";
import { outlookCalendarInstructions } from "../src/modules/ingestion/sources/outlook-calendar/instructions.js";

describe("Outlook Calendar instructions", () => {
  it("name the layout, the front matter keys, the sections and what is left out", () => {
    const text = outlookCalendarInstructions.render([]);
    for (const expected of [
      "<calendar name>__<calendar-id-token>", "<subject>__<id-token>.md", "YYYY/MM", "(no subject)", "moat8_source_object_id", "moat8_calendar_id", "moat8_ical_uid",
      "moat8_recurring", "moat8_all_day", "moat8_time_zone", "## Recurrence", "## Changed occurrences", "## Cancelled occurrences", "exclusive", "attachments", "dial-in",
    ]) expect(text).toContain(expected);
    // Dedicated conference fields are left out, but the description is copied as written and may carry passcodes.
    expect(text).toContain("copied as written");
    expect(text).not.toContain("never saved");
    expect(outlookCalendarInstructions.directory).toBe("outlook_calendar");
  });
});
