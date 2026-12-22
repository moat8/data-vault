import { describe, expect, it, vi } from "vitest";

const sent: { subject?: string; text?: string; html?: string }[] = [];
vi.mock("nodemailer", () => ({
  createTransport: () => ({
    sendMail: async (message: { subject?: string; text?: string; html?: string }) => {
      sent.push(message);
    },
  }),
}));

const { EmailSignInMailer } = await import("../src/modules/identity/email-sign-in.mailer.js");
type Config = ConstructorParameters<typeof EmailSignInMailer>[0];

/**
 * **Two messages, two subjects**. The sign-in link's message is
 * unchanged; the step-up link's says what it is in the subject and that opening it is the whole
 * confirmation. nodemailer is replaced, so this reads exactly what would have been handed to the relay.
 */
function mailer() {
  const config = {
    config: { smtp: { host: "relay.test", port: 587, from: "Moat8 <no-reply@vault.example.test>", plaintext: false } },
  } as unknown as Config;
  return new EmailSignInMailer(config);
}

describe("the messages", () => {
  it("keeps the sign-in link's subject", async () => {
    await mailer().send({ to: "ada@example.com", url: "https://vault.test/app/sign-in/email?token=t" });
    expect(sent.at(-1)?.subject).toBe("Your Moat8 Data Vault sign-in link");
  });

  it("titles the step-up link as a confirmation, and says opening it is enough", async () => {
    await mailer().send({ to: "ada@example.com", url: "https://vault.test/app/confirm/email?token=t", kind: "step-up" });
    const message = sent.at(-1);
    expect(message?.subject).toBe("Confirm it's you in Moat8");
    expect(message?.text).toContain("opening it is the confirmation");
    expect(message?.text).toContain("https://vault.test/app/confirm/email?token=t");
    expect(message?.html).toContain("Confirm it's you in Moat8");
  });
});
