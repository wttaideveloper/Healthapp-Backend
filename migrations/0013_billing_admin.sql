-- Admin "Subscriptions & Purchases": transaction history, RevenueCat backfill bookkeeping, and one unified read view.
--
-- ADDITIVE ONLY: three new tables, two nullable columns, one view. No existing table loses or rewrites anything, no access
-- changes, and the previous application version runs unchanged against the migrated schema (rollback-safe).

ALTER TABLE "store_entitlements" ADD COLUMN "purchased_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "store_entitlements" ADD COLUMN "cancelled_at" timestamp with time zone;--> statement-breakpoint

CREATE TABLE "billing_transactions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider" text NOT NULL,
	"provider_transaction_id" text NOT NULL,
	"dedupe_key" text NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'completed' NOT NULL,
	"user_id" uuid,
	"provider_customer_id" text,
	"provider_subscription_id" text,
	"store_entitlement_id" uuid,
	"product_id" text,
	"platform" text,
	"is_sandbox" boolean DEFAULT false NOT NULL,
	"amount" numeric(14, 4),
	"currency" text,
	"amount_usd" numeric(14, 4),
	"tax_percentage" numeric(8, 4),
	"commission_percentage" numeric(8, 4),
	"proceeds_usd" numeric(14, 4),
	"refund_amount" numeric(14, 4),
	"refunded_at" timestamp with time zone,
	"refund_reason" text,
	"refund_of_key" text,
	"occurred_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone,
	"source" text NOT NULL,
	"observed_at" timestamp with time zone NOT NULL,
	"source_event_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
ALTER TABLE "billing_transactions" ADD CONSTRAINT "billing_transactions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing_transactions" ADD CONSTRAINT "billing_transactions_store_entitlement_id_fk" FOREIGN KEY ("store_entitlement_id") REFERENCES "public"."store_entitlements"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "billing_transactions_provider_dedupe_unique" ON "billing_transactions" USING btree ("provider","dedupe_key");--> statement-breakpoint
CREATE INDEX "idx_billing_transactions_user_id" ON "billing_transactions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_billing_transactions_occurred_at" ON "billing_transactions" USING btree ("occurred_at");--> statement-breakpoint
CREATE INDEX "idx_billing_transactions_subscription" ON "billing_transactions" USING btree ("provider","provider_subscription_id");--> statement-breakpoint
CREATE INDEX "idx_billing_transactions_product" ON "billing_transactions" USING btree ("product_id");--> statement-breakpoint

CREATE TABLE "rc_backfill_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"status" text NOT NULL,
	"scope" text NOT NULL,
	"triggered_by_user_id" uuid,
	"triggered_by_email" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"heartbeat_at" timestamp with time zone DEFAULT now() NOT NULL,
	"users_considered" integer DEFAULT 0 NOT NULL,
	"customers_fetched" integer DEFAULT 0 NOT NULL,
	"subscriptions_applied" integer DEFAULT 0 NOT NULL,
	"transactions_recorded" integer DEFAULT 0 NOT NULL,
	"unmatched_recorded" integer DEFAULT 0 NOT NULL,
	"error_count" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX "idx_rc_backfill_runs_started_at" ON "rc_backfill_runs" USING btree ("started_at");--> statement-breakpoint
-- At most one backfill may be running at any moment.
CREATE UNIQUE INDEX "rc_backfill_runs_single_running" ON "rc_backfill_runs" USING btree ((true)) WHERE "status" = 'running';--> statement-breakpoint

CREATE TABLE "rc_unmatched_customers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"rc_app_user_id" text NOT NULL,
	"reason" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"source" text NOT NULL,
	"product_id" text,
	"store_entitlement_id" uuid,
	"events_count" integer DEFAULT 1 NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"review_note" text,
	"reviewed_by_user_id" uuid,
	"reviewed_at" timestamp with time zone,
	"resolved_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
ALTER TABLE "rc_unmatched_customers" ADD CONSTRAINT "rc_unmatched_customers_store_entitlement_id_fk" FOREIGN KEY ("store_entitlement_id") REFERENCES "public"."store_entitlements"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rc_unmatched_customers" ADD CONSTRAINT "rc_unmatched_customers_resolved_user_id_users_id_fk" FOREIGN KEY ("resolved_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "rc_unmatched_customers_app_user_unique" ON "rc_unmatched_customers" USING btree ("rc_app_user_id");--> statement-breakpoint
CREATE INDEX "idx_rc_unmatched_customers_status" ON "rc_unmatched_customers" USING btree ("status");--> statement-breakpoint

-- One row per subscription, both providers, in one vocabulary. READ ONLY: nothing writes through this view.
--
-- status (what the admin sees) follows exactly the rules the app's access check uses, and provider_status keeps the
-- provider's own word:
--   * a cancellation (auto-renew off) is "cancelled" and still has access until the paid period ends; it is NOT "expired";
--   * "expired" only when the provider said the subscription ended, or the paid period (plus a RevenueCat grace period, or
--     the 6-hour renewal-confirmation window of a verified renewing subscription) has run out;
--   * Stripe past_due / unpaid are "billing_issue" and grant nothing (past_due's new period is unpaid).
-- has_access mirrors the entitlement service (hasStoreAccess / isStripeSubscriptionActive).
CREATE VIEW "admin_subscription_overview" AS
SELECT o.*,
       (o.status IN ('active', 'trialing', 'cancelled')
        OR (o.provider = 'revenuecat' AND o.status IN ('grace_period', 'billing_issue', 'paused'))) AS has_access
FROM (
  SELECT
    'revenuecat'::text AS provider,
    se.id AS record_id,
    se.owner_user_id AS user_id,
    u.name AS user_name,
    u.email AS user_email,
    se.product_id AS product_id,
    se.entitlement_id AS entitlement_id,
    (CASE
       WHEN se.platform = 'macos' THEN 'macos'
       WHEN se.platform = 'android' OR se.store = 'play_store' THEN 'android'
       ELSE 'ios'
     END)::text AS platform,
    (CASE
       WHEN se.status IN ('expired', 'refunded', 'revoked') THEN se.status
       WHEN NOT se.is_active THEN 'expired'
       WHEN GREATEST(se.expires_at, se.grace_period_expires_at) IS NOT NULL
            AND now() >= GREATEST(se.expires_at, se.grace_period_expires_at)
                         + (CASE WHEN se.auto_renewing AND se.status IN ('active', 'trialing') AND se.last_verified_at IS NOT NULL
                                 THEN interval '6 hours' ELSE interval '0 hours' END)
         THEN 'expired'
       WHEN se.status = 'billing_issue' AND se.expires_at IS NOT NULL AND now() >= se.expires_at THEN 'grace_period'
       ELSE se.status
     END)::text AS status,
    se.status AS provider_status,
    COALESCE(se.purchased_at, first_tx.occurred_at) AS purchased_at,
    GREATEST(se.expires_at, se.grace_period_expires_at) AS expires_at,
    se.cancelled_at AS cancelled_at,
    se.auto_renewing AS auto_renewing,
    se.is_sandbox AS is_sandbox,
    se.rc_app_user_id AS provider_customer_id,
    se.original_transaction_id AS provider_subscription_id,
    se.last_verified_at AS last_synced_at,
    se.last_verified_source AS last_sync_source,
    last_tx.amount AS price,
    last_tx.currency AS currency,
    se.created_at AS recorded_at
  FROM store_entitlements se
  LEFT JOIN users u ON u.id = se.owner_user_id
  LEFT JOIN LATERAL (
    SELECT min(t.occurred_at) AS occurred_at
    FROM billing_transactions t
    WHERE t.provider = 'revenuecat' AND t.provider_subscription_id = se.original_transaction_id
      AND t.kind IN ('initial_purchase', 'purchase', 'trial_start')
  ) first_tx ON true
  LEFT JOIN LATERAL (
    SELECT t.amount, t.currency
    FROM billing_transactions t
    WHERE t.provider = 'revenuecat' AND t.provider_subscription_id = se.original_transaction_id
      AND t.amount IS NOT NULL AND t.kind IN ('initial_purchase', 'renewal', 'purchase')
    ORDER BY t.occurred_at DESC
    LIMIT 1
  ) last_tx ON true

  UNION ALL

  SELECT
    'stripe'::text AS provider,
    ss.id AS record_id,
    ss.user_id AS user_id,
    u.name AS user_name,
    u.email AS user_email,
    ss.price_id AS product_id,
    NULL::text AS entitlement_id,
    'web_desktop'::text AS platform,
    (CASE
       WHEN ss.provider_status = 'refunded' THEN 'refunded'
       WHEN ss.provider_status = 'disputed' THEN 'revoked'
       WHEN ss.status IN ('canceled', 'incomplete_expired') THEN 'expired'
       WHEN ss.status IN ('past_due', 'unpaid') THEN 'billing_issue'
       WHEN ss.status = 'incomplete' THEN 'pending'
       WHEN ss.status = 'paused' THEN 'paused'
       WHEN ss.status IN ('active', 'trialing') AND ss.current_period_end IS NOT NULL AND now() >= ss.current_period_end THEN 'expired'
       WHEN ss.status IN ('active', 'trialing') AND ss.cancel_at_period_end THEN 'cancelled'
       WHEN ss.status = 'trialing' THEN 'trialing'
       WHEN ss.status = 'active' THEN 'active'
       ELSE ss.status
     END)::text AS status,
    ss.status AS provider_status,
    COALESCE(
      CASE WHEN (ss.payload_json ->> 'start_date') ~ '^[0-9]+$' THEN to_timestamp((ss.payload_json ->> 'start_date')::bigint) END,
      first_tx.occurred_at,
      ss.created_at
    ) AS purchased_at,
    ss.current_period_end AS expires_at,
    CASE WHEN (ss.payload_json ->> 'canceled_at') ~ '^[0-9]+$' THEN to_timestamp((ss.payload_json ->> 'canceled_at')::bigint) END AS cancelled_at,
    ss.auto_renewing AS auto_renewing,
    COALESCE((ss.payload_json ->> 'livemode') = 'false', false) AS is_sandbox,
    ss.stripe_customer_id AS provider_customer_id,
    ss.stripe_subscription_id AS provider_subscription_id,
    ss.last_verified_at AS last_synced_at,
    (CASE WHEN ss.last_verified_at IS NULL THEN NULL ELSE 'stripe_api' END)::text AS last_sync_source,
    (CASE WHEN last_tx.amount IS NOT NULL THEN last_tx.amount
          WHEN (ss.payload_json #>> '{items,data,0,price,unit_amount}') ~ '^[0-9]+$'
            THEN (ss.payload_json #>> '{items,data,0,price,unit_amount}')::numeric
                 / (CASE WHEN upper(ss.payload_json ->> 'currency') IN ('BIF','CLP','DJF','GNF','JPY','KMF','KRW','MGA','PYG','RWF','UGX','VND','VUV','XAF','XOF','XPF')
                         THEN 1 ELSE 100 END)
     END)::numeric AS price,
    (CASE WHEN last_tx.amount IS NOT NULL THEN last_tx.currency ELSE upper(ss.payload_json ->> 'currency') END)::text AS currency,
    ss.created_at AS recorded_at
  FROM stripe_subscriptions ss
  LEFT JOIN users u ON u.id = ss.user_id
  LEFT JOIN LATERAL (
    SELECT min(t.occurred_at) AS occurred_at
    FROM billing_transactions t
    WHERE t.provider = 'stripe' AND t.provider_subscription_id = ss.stripe_subscription_id
      AND t.kind IN ('initial_purchase', 'purchase', 'trial_start')
  ) first_tx ON true
  LEFT JOIN LATERAL (
    SELECT t.amount, t.currency
    FROM billing_transactions t
    WHERE t.provider = 'stripe' AND t.provider_subscription_id = ss.stripe_subscription_id
      AND t.amount IS NOT NULL AND t.kind IN ('initial_purchase', 'renewal', 'purchase')
    ORDER BY t.occurred_at DESC
    LIMIT 1
  ) last_tx ON true
) o;
