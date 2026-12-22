import { Controller, Post, Req, Res } from "@nestjs/common";
import { TELEGRAM_WEBHOOK_PATH } from "@moat8/contract";
import { Public } from "../../platform/http/public.decorator.js";
import { TELEGRAM_SECRET_HEADER, TelegramWebhookService } from "./telegram-webhook.service.js";

/**
 * ⚠⚠ **`POST /api/telegram/webhook` — where Telegram delivers, and the fifth unauthenticated write**.
 *
 * The first public write with a **standing** credential rather than a single-use one, because
 * Telegram's protocol offers nothing else for a push. What stands in for single use, and is argued in
 * `test/route-invariants.test.ts`'s header: the secret is 256 bits, stored only as its hash,
 * re-minted at every `setWebhook`, dead at disconnect, never in a URL or a log; every failure is one
 * `404`; the write it authorises is confined to one Connection's store; and **the answer never
 * carries stored data back**.
 *
 * The only member of its class, so a class-level `@Public()` cannot leak onto a neighbour
 * [`connect.module.ts`'s reason]. It takes the raw request and response: the body arrives as bytes
 * (`platform/http/raw-body.ts`), the case pipe and interceptor never touch Telegram's dialect, and the
 * handler writes its own answer — empty `200`, `200` with the one `sendMessage` a private message gets, or the
 * house envelope the service throws.
 */

interface WebhookRequest {
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body?: unknown;
}

interface WebhookResponse {
  status(code: number): unknown;
  setHeader(name: string, value: string): unknown;
  end(body?: string): unknown;
}

// The whole path, as `OAUTH_CALLBACK_PATH` is: it is registered with Telegram for every bot, so it is
// one constant in the wire contract and changing it strands them all [`packages/contract/src/paths.ts`].
@Controller(TELEGRAM_WEBHOOK_PATH)
export class TelegramWebhookController {
  readonly #webhook: TelegramWebhookService;

  constructor(webhook: TelegramWebhookService) {
    this.#webhook = webhook;
  }

  @Public(
    "telegram-connector spec §5: Telegram calls it with no session and no bearer token; the credential is the " +
      "secret header, matched by its SHA-256 to one push-endpoint row, and every failure is one 404",
  )
  @Post()
  async receive(@Req() request: WebhookRequest, @Res() response: WebhookResponse): Promise<void> {
    const reply = await this.#webhook.receive(request.headers[TELEGRAM_SECRET_HEADER], request.body);
    response.status(200);
    if (reply === null) {
      response.end();
      return;
    }
    // Telegram's own dialect, written as is: no case conversion, no envelope.
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify(reply));
  }
}
