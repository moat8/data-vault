import { fileURLToPath } from "node:url";
import { createTransport } from "nodemailer";
import { smtpTransportOptions } from "./modules/identity/email-sign-in.mailer.js";
import { loadAppConfig } from "./platform/config/load-config.js";

/**
 * **Can this server reach its relay**  — the on-prem
 * installer's last question, asked after the stack is up:
 *
 *     docker compose exec -T api node apps/api/dist/main.smtp-check.js
 *
 * It connects, upgrades or opens TLS, and logs in exactly as the mailer would
 * [`smtpTransportOptions`], and sends nothing. Needed because a sign-in request answers `200` even
 * when the relay refuses: without this, a wrong port or password surfaces as somebody waiting
 * for a message that never comes, with the relay's words only in the api's log.
 *
 * Exit codes are the interface: `0` the relay accepted us, or there is none to check; `1` it did not,
 * and the relay's own error is printed.
 */
export async function main(): Promise<number> {
  const smtp = loadAppConfig().smtp;
  if (!smtp) {
    console.log("smtp-check: no SMTP_HOST, nothing to check");
    return 0;
  }
  try {
    await createTransport(smtpTransportOptions(smtp)).verify();
    console.log(`smtp-check: ${smtp.host}:${smtp.port} accepted the connection${smtp.user ? " and the login" : ""}`);
    return 0;
  } catch (error: unknown) {
    console.error(`smtp-check: ${smtp.host}:${smtp.port} refused: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

// Guarded so tests can import `main` without running it; the same shape as the other entrypoints.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error("smtp-check: failed", error);
      process.exitCode = 1;
    },
  );
}
