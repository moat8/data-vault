import { test as base, expect } from "@playwright/test";

/**
 * **Playwright's `test`, plus one thing nobody has to remember: a page that violated the Content
 * Security Policy fails the test that loaded it** [`src/routing/security-headers.ts`].
 *
 * This exists because a CSP violation is *quiet*. The browser refuses the resource, logs a line and
 * carries on, so a blocked stylesheet is not an error — it is a modal that opens with no scroll lock
 * and a walk that still passes. Every spec in this directory drives real screens under the real
 * policy (`vite preview` serves the headers `apps/web/Caddyfile` serves in production), and the
 * violation they would each be most likely to produce is the one nobody asserted on.
 *
 * The fixture is `auto`, so importing `test` from here is the whole of the opt-in: a spec cannot
 * use this harness and skip the check, and a new spec gets it by copying its neighbour's import.
 *
 * ⚠ It watches **console errors**, which is where Chromium reports a refusal — not
 * `securitypolicyviolation`, which would need a listener injected into every document including the
 * ones a navigation replaces. The message text is Chromium's, and it is matched loosely on purpose:
 * the assertion is "no refusal mentioned CSP", not an exact string another version could reword.
 */
export const test = base.extend<{ noPolicyViolations: void }>({
  noPolicyViolations: [
    async ({ page }, use) => {
      const violations: string[] = [];
      page.on("console", (message) => {
        const text = message.text();
        if (message.type() === "error" && /content security policy/i.test(text)) violations.push(text);
      });

      await use();

      // After the test body, so a violation is reported against the test that caused it and the
      // screenshot Playwright keeps is of the screen it happened on.
      expect(violations, "the page refused something under the Content Security Policy").toEqual([]);
    },
    { auto: true },
  ],
});

export { expect };
