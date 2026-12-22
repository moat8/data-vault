import { Injectable } from "@nestjs/common";
import { createTransport, type Transporter } from "nodemailer";
import type SMTPTransport from "nodemailer/lib/smtp-transport/index.js";
import type { SmtpConfig } from "../../platform/config/config.schema.js";
import { ConfigService } from "../../platform/config/config.service.js";

/**
 * **The messages this system sends**.
 *
 * nodemailer over Google Workspace's SMTP relay — `smtp-relay.gmail.com:587`, STARTTLS, and on the
 * dev contour no `AUTH` at all: the relay authorises by the sending IP, which is why `SMTP_USER` and
 * `SMTP_PASSWORD` are optional and are only attached when both are set.
 *
 * ## Development with no relay prints the link, and does not go through the app logger
 *
 *  Without SMTP a development boot writes one line to stdout and that is how the flow is tested
 * locally. It is `process.stdout.write` rather than a `Logger` call **on purpose**:
 * `RedactingConsoleLogger` replaces any URL carrying a `token=` parameter with `[redacted-url]`
 * [`platform/http/log-redaction.ts`], which is exactly right for the live credentials that rule was
 * written for — and would make this line useless. So the exception is spelled here, once, fenced to
 * a development boot that has no relay, and nowhere else: **outside development a missing relay is a
 * `503`, never a link in a log** [D5, `email-sign-in.service.ts`].
 */

/**
 * One subject per message, not templated. There were one message and one subject until the
 * step-up link, which is a second message rather than a variable in
 * the first: what it asks of the reader — *open this in the browser you were using* — is different.
 */
const SUBJECT = "Your Moat8 Data Vault sign-in link";
const STEP_UP_SUBJECT = "Confirm it's you in Moat8";

/** Which message: the sign-in link, or the step-up link a signed-in person asked for. */
export type MailKind = "sign-in" | "step-up";

/**
 * **Every stage of the SMTP conversation is bounded, because `sendMail` holds an HTTP response open.**
 *
 * nodemailer's own defaults are two minutes on the connect and on the greeting, which is not a
 * timeout so much as a promise that a wedged relay becomes a wedged request. All three are needed
 * and they are three different failures: `connectionTimeout` is a relay that does not accept TCP,
 * `greetingTimeout` is one that accepts and never speaks (the shape a network-level block takes),
 * and `socketTimeout` is one that stops mid-conversation. Ten seconds is far above a healthy
 * round trip to `smtp-relay.gmail.com` and far below anything a person waiting on a form will sit
 * through.
 */
const SMTP_TIMEOUT_MS = 10_000;

/** What the tester greps for in `docker compose logs api` [D6, userflow f1]. */
const DEV_LOG_PREFIX = "email-sign-in link: ";
const DEV_STEP_UP_LOG_PREFIX = "email-step-up link: ";

/**
 * The domain to greet the relay with, taken from the envelope sender — `MAIL_FROM` carries one of our
 * domains, while `PUBLIC_ORIGIN` can be a subdomain the Workspace account does not own.
 */
export function ehloName(from: string): string | undefined {
  return /@([^\s>]+)/.exec(from)?.[1];
}

/** The port where a relay speaks TLS from the first byte rather than upgrading [RFC 8314]. */
const IMPLICIT_TLS_PORT = 465;

/**
 * How this process talks to the relay — exported because `main.smtp-check.ts` must talk to it the
 * same way, or the installer's check would pass a relay the mailer then fails on.
 */
export function smtpTransportOptions(smtp: SmtpConfig): SMTPTransport.Options {
  const implicitTls = smtp.port === IMPLICIT_TLS_PORT && !smtp.plaintext;
  return {
    host: smtp.host,
    port: smtp.port,
    // The relay authorises by IP and takes no `AUTH`, so it insists on being greeted by one of our
    // own domains [D7]. Left to itself nodemailer greets with the machine's hostname — inside the
    // container a hex id — and the relay answers `421 4.7.0 Try again later` and hangs up on the
    // EHLO, before any envelope is sent. Verified on the prod VM: default name fails, this passes.
    ...(ehloName(smtp.from) !== undefined ? { name: ehloName(smtp.from) } : {}),
    // `secure: false` with `requireTLS` is STARTTLS on 587 — the connection opens in the clear and
    // is refused unless it upgrades. Not the same as `secure: false` alone, which would happily
    // send in the clear if the relay declined `STARTTLS`. On 465 the relay expects TLS before its
    // greeting [on-prem package: a customer's own relay], so `secure: true` — and opening in the
    // clear there would only wait out `greetingTimeout`.
    //
    // The one exception is `SMTP_PLAINTEXT`, which `config.schema.ts` refuses outside development:
    // the local Mailpit offers no `STARTTLS`, and `ignoreTLS` rather than `requireTLS: false`
    // alone so the choice is stated in both directions — never upgrade, rather than "upgrade if
    // offered", which would make a test pass on one Mailpit flag and fail on another.
    secure: implicitTls,
    requireTLS: !implicitTls && !smtp.plaintext,
    ignoreTLS: smtp.plaintext,
    connectionTimeout: SMTP_TIMEOUT_MS,
    greetingTimeout: SMTP_TIMEOUT_MS,
    socketTimeout: SMTP_TIMEOUT_MS,
    ...(smtp.user !== undefined && smtp.password !== undefined
      ? { auth: { user: smtp.user, pass: smtp.password } }
      : {}),
  };
}

@Injectable()
export class EmailSignInMailer {
  readonly #config: ConfigService;
  #transport: Transporter | undefined;

  constructor(config: ConfigService) {
    this.#config = config;
  }

  /** Whether a relay is configured at all. `false` is a `503` outside development [D5]. */
  get isConfigured(): boolean {
    return this.#config.config.smtp !== undefined;
  }

  /**
   * Sends the link, or — in a development boot with no relay — prints it.
   *
   * The caller has already decided this address may be mailed [`email-sign-in.service.ts`]; nothing
   * about who or how often is decided here.
   */
  async send(input: { readonly to: string; readonly url: string; readonly kind?: MailKind }): Promise<void> {
    const stepUp = input.kind === "step-up";
    const smtp = this.#config.config.smtp;
    if (!smtp) {
      process.stdout.write(`${stepUp ? DEV_STEP_UP_LOG_PREFIX : DEV_LOG_PREFIX}${input.url}\n`);
      return;
    }

    this.#transport ??= createTransport(smtpTransportOptions(smtp));

    await this.#transport.sendMail({
      from: smtp.from,
      to: input.to,
      subject: stepUp ? STEP_UP_SUBJECT : SUBJECT,
      text: stepUp ? stepUpTextBody(input.url) : textBody(input.url),
      html: stepUp ? stepUpHtmlBody(input.url) : htmlBody(input.url),
    });
  }
}

/**
 * The plain-text part, and it is not a fallback [D6]: a text part is what stops the message reading
 * as bulk to a spam filter, and it is what a terminal mail client shows. One link, the TTL in words,
 * and the sentence that tells somebody who did not ask for this that they need do nothing.
 */
function textBody(url: string): string {
  return [
    "Sign in to Moat8 Data Vault",
    "",
    "Open this link to finish signing in:",
    url,
    "",
    "The link works once and expires in 15 minutes.",
    "",
    "If you did not ask to sign in, ignore this message — nothing has changed, and nobody",
    "can use this link but you.",
    "",
  ].join("\n");
}

/**
 * The HTML part: minimal, and **every colour stated** [D6].
 *
 * A mail client in dark mode recolours what a message leaves unstated, and the usual result is black
 * text on a background it has just made black. So the background, the text and the button all carry
 * explicit values rather than inheriting. Inline styles for the same reason every mail does it —
 * `<style>` blocks are stripped by several clients — and no image, no tracking pixel, no web font.
 */
function htmlBody(url: string): string {
  const escaped = escapeHtml(url);
  return [
    `<body style="margin:0;padding:24px;background-color:#ffffff;color:#111111;`,
    `font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;font-size:16px;line-height:1.5">`,
    `<h1 style="margin:0 0 16px;font-size:20px;color:#111111">Sign in to Moat8 Data Vault</h1>`,
    `<p style="margin:0 0 24px;color:#111111">Open this link to finish signing in.</p>`,
    `<p style="margin:0 0 24px"><a href="${escaped}" `,
    `style="display:inline-block;padding:12px 20px;background-color:#111111;color:#ffffff;`,
    `text-decoration:none;border-radius:6px">Sign in</a></p>`,
    `<p style="margin:0 0 8px;color:#444444;font-size:14px">The link works once and expires in 15 minutes.</p>`,
    `<p style="margin:0 0 24px;color:#444444;font-size:14px">If you did not ask to sign in, ignore this `,
    `message — nothing has changed.</p>`,
    `<p style="margin:0;color:#666666;font-size:12px;word-break:break-all">${escaped}</p>`,
    `</body>`,
  ].join("");
}

/**
 * The step-up link's plain-text part. The one instruction the sign-in
 * link does not need is the first thing it says: the link works only in the browser that asked for
 * it, and opening it there is the whole confirmation — the page it opens confirms without a button.
 */
function stepUpTextBody(url: string): string {
  return [
    "Confirm it's you in Moat8",
    "",
    "You asked to confirm it's you before a change in Moat8. Open this link in the same browser —",
    "opening it is the confirmation:",
    url,
    "",
    "The link works once, only in that browser, and expires in 15 minutes.",
    "",
    "If you did not ask for this, ignore this message — nothing has changed.",
    "",
  ].join("\n");
}

/** The step-up link's HTML part, on the sign-in link's rules: every colour stated, no image. */
function stepUpHtmlBody(url: string): string {
  const escaped = escapeHtml(url);
  return [
    `<body style="margin:0;padding:24px;background-color:#ffffff;color:#111111;`,
    `font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;font-size:16px;line-height:1.5">`,
    `<h1 style="margin:0 0 16px;font-size:20px;color:#111111">Confirm it's you in Moat8</h1>`,
    `<p style="margin:0 0 24px;color:#111111">You asked to confirm it's you before a change in Moat8. `,
    `Open this link in the same browser — opening it is the confirmation.</p>`,
    `<p style="margin:0 0 24px"><a href="${escaped}" `,
    `style="display:inline-block;padding:12px 20px;background-color:#111111;color:#ffffff;`,
    `text-decoration:none;border-radius:6px">Confirm it's me</a></p>`,
    `<p style="margin:0 0 8px;color:#444444;font-size:14px">The link works once, only in that browser, `,
    `and expires in 15 minutes.</p>`,
    `<p style="margin:0 0 24px;color:#444444;font-size:14px">If you did not ask for this, ignore this `,
    `message — nothing has changed.</p>`,
    `<p style="margin:0;color:#666666;font-size:12px;word-break:break-all">${escaped}</p>`,
    `</body>`,
  ].join("");
}

/** The URL is ours, but it lands inside an attribute; escaping it is cheaper than reasoning about it. */
function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
