-- Durable outbox for the Stripe subscription confirmation email (first purchase and renewal).
--
-- Additive only: one new table with its constraints and indexes. No existing table, column or row is changed, so older
-- code is unaffected by it. Nothing is backfilled: payments made before this migration are never emailed.
--
--   pending     owed; waiting for its first send or for the next retry (next_attempt_at)
--   processing  claimed by a worker; locked_until is its lease. A worker that dies leaves the row here and the lease
--               expiry makes it claimable again
--   sent        accepted by the mail server (sent_at)
--   abandoned   not sent and not going to be (last_error says why; a note starting "Skipped:" is not a failure)
--
-- ROLLBACK (roll the application code back FIRST; emails still queued are lost):
--   BEGIN;
--   DROP TABLE "stripe_email_outbox";
--   DELETE FROM "drizzle"."__drizzle_migrations" WHERE "created_at" = 1796688000000;
--   COMMIT;
CREATE TABLE "stripe_email_outbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"recipient_email" text NOT NULL,
	"stripe_invoice_id" text NOT NULL,
	"stripe_subscription_id" text NOT NULL,
	"email_type" text NOT NULL,
	"payload_json" jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"locked_until" timestamp with time zone,
	"sent_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "stripe_email_outbox_status_check" CHECK ("status" IN ('pending', 'processing', 'sent', 'abandoned')),
	CONSTRAINT "stripe_email_outbox_type_check" CHECK ("email_type" IN ('purchase_confirmation', 'renewal_confirmation'))
);--> statement-breakpoint
ALTER TABLE "stripe_email_outbox" ADD CONSTRAINT "stripe_email_outbox_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "stripe_email_outbox_invoice_type_unique" ON "stripe_email_outbox" USING btree ("stripe_invoice_id","email_type");--> statement-breakpoint
CREATE INDEX "idx_stripe_email_outbox_open" ON "stripe_email_outbox" USING btree ("status","next_attempt_at") WHERE "status" IN ('pending', 'processing');--> statement-breakpoint
CREATE INDEX "idx_stripe_email_outbox_user_id" ON "stripe_email_outbox" USING btree ("user_id");
