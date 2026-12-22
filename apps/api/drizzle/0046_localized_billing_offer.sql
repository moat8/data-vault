-- 0046_localized_billing_offer — preserve legacy attempts; localization is recorded only by fresh server preview.
ALTER TABLE "billing_checkouts" ADD COLUMN "offer" jsonb;
