import { describe, expect, it } from "vitest";
import { outlookMailInstructions } from "../src/modules/ingestion/sources/outlook-mail/instructions.js";

describe("Outlook Mail instructions", () => {
  it("name the layout, the front matter keys and what is left out", () => {
    const text = outlookMailInstructions.render([]);
    for (const expected of ["<subject>__<id-token>.md", "YYYY/MM", "moat8_folder", "moat8_conversation_id", "moat8_internet_message_id", "moat8_received_at", "Attachments (content is not saved)", "Read state", "(no subject)", "online archive"]) expect(text).toContain(expected);
    expect(outlookMailInstructions.directory).toBe("outlook_mail");
  });
});
