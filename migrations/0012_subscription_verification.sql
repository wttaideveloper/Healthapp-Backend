-- Server-side subscription verification (RevenueCat webhook + REST verification, hardened Stripe handling).
--
-- ADDITIVE ONLY: no table, column or row is dropped, renamed or rewritten, and no access is revoked.
-- Every new column is nullable or has a default, so existing rows keep working unchanged and the previous
-- application version keeps running against the migrated schema (rollback-safe).
--
-- Existing store_entitlements rows were reported by the client before verification existed. They keep
-- last_verified_at = NULL, which the application reads as "legacy, honoured until its own expires_at" and
-- upgrades the next time RevenueCat verifies the same purchase.

-- Ownership ledger: richer subscription state and the ordering clock that makes late/replayed events harmless.
ALTER TABLE "store_entitlements" ADD COLUMN "auto_renewing" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "store_entitlements" ADD COLUMN "grace_period_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "store_entitlements" ADD COLUMN "revoked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "store_entitlements" ADD COLUMN "is_sandbox" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "store_entitlements" ADD COLUMN "rc_app_user_id" text;--> statement-breakpoint
ALTER TABLE "store_entitlements" ADD COLUMN "last_verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "store_entitlements" ADD COLUMN "last_verified_source" text;--> statement-breakpoint
ALTER TABLE "store_entitlements" ADD COLUMN "owner_claimed_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "idx_store_entitlements_store_latest_tx" ON "store_entitlements" USING btree ("store","latest_transaction_id");--> statement-breakpoint

-- Carry over what is already known so nothing the customer sees changes.
UPDATE "store_entitlements" SET "owner_claimed_at" = "created_at" WHERE "owner_user_id" IS NOT NULL;--> statement-breakpoint
UPDATE "store_entitlements" AS se
SET "auto_renewing" = rs."auto_renewing"
FROM "revenuecat_subscriptions" AS rs
WHERE se."owner_user_id" = rs."user_id"
  AND se."original_transaction_id" = rs."original_transaction_id";--> statement-breakpoint

-- Provider event log: processing status, so a stale/ignored/conflicting event is distinguishable from an applied one.
ALTER TABLE "billing_events" ADD COLUMN "status" text DEFAULT 'processed' NOT NULL;--> statement-breakpoint
ALTER TABLE "billing_events" ADD COLUMN "detail" text;--> statement-breakpoint
ALTER TABLE "billing_events" ADD COLUMN "user_id" uuid;--> statement-breakpoint

-- Stripe: when the row was last read from Stripe (older reads must not overwrite newer ones).
ALTER TABLE "stripe_subscriptions" ADD COLUMN "last_verified_at" timestamp with time zone;
