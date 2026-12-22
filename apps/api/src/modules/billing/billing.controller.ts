import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Req,
  Res,
  UseFilters,
} from "@nestjs/common";
import {
  billingCheckoutRequestSchema,
  billingPricesRequestSchema,
  billingLocationSchema,
  billingCheckoutCancelRequestSchema,
  billingPortalRequestSchema,
} from "@moat8/contract";
import { z } from "zod";
import { ApiError } from "../../platform/http/api-error.js";
import { Public } from "../../platform/http/public.decorator.js";
import { requireSessionRequest } from "../../platform/http/principal.js";
import { BillingService } from "./billing.service.js";
import { PaddleUnavailable } from "./paddle.js";
import { BillingNavigationFilter } from "./billing-navigation.filter.js";
interface Response {
  setHeader(name: string, value: string): void;
  status(code: number): void;
  end(): void;
}
function parsed<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success)
    throw new ApiError(400, "validation_failed", "Invalid billing request");
  return result.data;
}
@Controller("/api/dashboard/billing")
export class BillingController {
  constructor(readonly billing: BillingService) {}
  @Get()
  async summary(
    @Req() request: object,
    @Res({ passthrough: true }) response: Response,
  ) {
    response.setHeader("Cache-Control", "no-store");
    return this.billing.summary(
      requireSessionRequest(request).session.accountId,
    );
  }
  @Post("prices")
  @HttpCode(200)
  async prices(
    @Req() request: {ip?: string},
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ) {
    requireSessionRequest(request);
    response.setHeader("Cache-Control", "no-store");
    const {intervals, location: input} = parsed(z.strictObject({
      intervals: billingPricesRequestSchema.shape.intervals,
      location: z.strictObject({countryCode: billingLocationSchema.shape.country_code, postalCode: billingLocationSchema.shape.postal_code}).optional(),
    }), body);
    const location = input ? {country_code: input.countryCode, ...(input.postalCode ? {postal_code: input.postalCode} : {})} : undefined;
    return this.available(() => this.billing.prices(intervals, location, request.ip));
  }
  @Post("checkout")
  @HttpCode(200)
  async checkout(
    @Req() request: {ip?: string},
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ) {
    response.setHeader("Cache-Control", "no-store");
    const { interval, location: input } = parsed(z.strictObject({
      interval: billingCheckoutRequestSchema.shape.interval,
      location: z.strictObject({countryCode: billingLocationSchema.shape.country_code, postalCode: billingLocationSchema.shape.postal_code}).optional(),
    }), body);
    const location = input ? {country_code: input.countryCode, ...(input.postalCode ? {postal_code: input.postalCode} : {})} : undefined;
    const result = await this.available(() =>
      this.billing.checkout(
        requireSessionRequest(request).session.accountId,
        interval, location, request.ip,
      ),
    );
    if (result.state === "pending") response.status(202);
    return result;
  }
  @Post("checkout/cancel")
  @HttpCode(200)
  async cancel(
    @Req() request: object,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ) {
    response.setHeader("Cache-Control", "no-store");
    const { attemptId } = parsed(
      z.strictObject({
        attemptId: billingCheckoutCancelRequestSchema.shape.attempt_id,
      }),
      body,
    );
    const result = await this.available(() =>
      this.billing.cancelCheckout(
        requireSessionRequest(request).session.accountId,
        attemptId,
      ),
    );
    if (result.state === "pending") response.status(202);
    return result;
  }
  @Post("portal")
  @HttpCode(200)
  async portal(
    @Req() request: object,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ) {
    response.setHeader("Cache-Control", "no-store");
    const input = parsed(z.union([
      z.strictObject({}),
      z.strictObject({cancelSubscriptionId: billingPortalRequestSchema.options[1].shape.cancel_subscription_id}),
    ]), body);
    return this.available(() =>
      this.billing.portal(requireSessionRequest(request).session.accountId,
        "cancelSubscriptionId" in input ? input.cancelSubscriptionId : undefined),
    );
  }
  @Get("portal")
  @UseFilters(BillingNavigationFilter)
  async portalRedirect(
    @Req() request: object,
    @Res() response: Response,
  ): Promise<void> {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Referrer-Policy", "no-referrer");
    const { url } = await this.available(() =>
      this.billing.portal(requireSessionRequest(request).session.accountId),
    );
    response.setHeader("Location", url);
    response.status(302);
    response.end();
  }
  @Get("transactions/:id/invoice")
  @UseFilters(BillingNavigationFilter)
  async invoiceRedirect(
    @Req() request: object,
    @Param("id") id: string,
    @Res() response: Response,
  ): Promise<void> {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Referrer-Policy", "no-referrer");
    const transactionId = parsed(z.uuid(), id);
    const { url } = await this.available(() =>
      this.billing.invoice(requireSessionRequest(request).session.accountId, transactionId),
    );
    response.setHeader("Location", url);
    response.status(302);
    response.end();
  }
  async available<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof PaddleUnavailable)
        throw new ApiError(
          503,
          "billing_provider_unavailable",
          "Billing provider temporarily unavailable",
          { retry_after_seconds: error.retryAfterSeconds },
          { cause: error },
        );
      throw error;
    }
  }
}
@Controller("/api/billing/paddle")
export class BillingPublicController {
  constructor(readonly billing: BillingService) {}
  @Get("config")
  @Public("Public Paddle.js environment and publishable token; no Account data")
  config(@Res({ passthrough: true }) response: Response) {
    response.setHeader("Cache-Control", "no-store");
    return this.billing.publicConfig();
  }
}
