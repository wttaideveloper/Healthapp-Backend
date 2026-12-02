import { boolean, index, numeric, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { users } from "./users";
import { storeEntitlements } from "./store-entitlements";
import { timestamps } from "./timestamps";

/**
 * One row per money movement the providers told us about (a payment, a renewal, a refund). The admin console's
 * Transactions page and every revenue figure read from here.
 *
 * Each provider keeps its own rows. (provider, dedupe_key) is unique, so the same transaction can never be counted twice
 * however many times, and from however many sources (webhook, API sync, historical backfill), it is reported.
 *
 * Money is exactly what the provider reported, in the currency it reported. A figure the provider did not report is NULL
 * and is shown as "Unavailable": never zero, never estimated, never converted.
 */
export const billingTransactions = pgTable(
    "billing_transactions",
    {
        id: uuid("id").primaryKey().defaultRandom(),
        /** revenuecat | stripe */
        provider: text("provider").notNull(),
        /** RevenueCat: the store transaction id. Stripe: the invoice id (payments) or the charge id (refunds). */
        providerTransactionId: text("provider_transaction_id").notNull(),
        /** "payment:<id>" or "refund:<id>". Unique per provider. */
        dedupeKey: text("dedupe_key").notNull(),
        /** initial_purchase | renewal | trial_start | purchase | refund */
        kind: text("kind").notNull(),
        /** completed | refunded (a payment that has been refunded) | reversed (a refund that was reversed) */
        status: text("status").default("completed").notNull(),

        userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
        providerCustomerId: text("provider_customer_id"),
        /** RevenueCat: the purchase chain's original transaction id. Stripe: the subscription id. */
        providerSubscriptionId: text("provider_subscription_id"),
        storeEntitlementId: uuid("store_entitlement_id").references(() => storeEntitlements.id, { onDelete: "set null" }),

        productId: text("product_id"),
        /** ios | android | macos | web_desktop */
        platform: text("platform"),
        isSandbox: boolean("is_sandbox").default(false).notNull(),

        /** Gross amount charged, in `currency`. */
        amount: numeric("amount", { precision: 14, scale: 4 }),
        currency: text("currency"),
        /** RevenueCat reports a USD-normalised price as well. */
        amountUsd: numeric("amount_usd", { precision: 14, scale: 4 }),
        taxPercentage: numeric("tax_percentage", { precision: 8, scale: 4 }),
        commissionPercentage: numeric("commission_percentage", { precision: 8, scale: 4 }),
        /** Only when the provider reports it (RevenueCat takehome). Never computed from assumptions. */
        proceedsUsd: numeric("proceeds_usd", { precision: 14, scale: 4 }),

        /** Refund rows: the amount refunded (positive), in `currency`. */
        refundAmount: numeric("refund_amount", { precision: 14, scale: 4 }),
        refundedAt: timestamp("refunded_at", { withTimezone: true }),
        refundReason: text("refund_reason"),
        /** Refund rows: the dedupe_key of the payment they refund. */
        refundOfKey: text("refund_of_key"),

        occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
        /** The end of the period this payment covers, when reported. */
        expiresAt: timestamp("expires_at", { withTimezone: true }),

        /** webhook | api_sync | api_backfill */
        source: text("source").notNull(),
        /** The provider's clock for the newest observation applied to this row (orders webhook vs API data). */
        observedAt: timestamp("observed_at", { withTimezone: true }).notNull(),
        sourceEventId: text("source_event_id"),
        ...timestamps,
    },
    (table) => [
        uniqueIndex("billing_transactions_provider_dedupe_unique").on(table.provider, table.dedupeKey),
        index("idx_billing_transactions_user_id").on(table.userId),
        index("idx_billing_transactions_occurred_at").on(table.occurredAt),
        index("idx_billing_transactions_subscription").on(table.provider, table.providerSubscriptionId),
        index("idx_billing_transactions_product").on(table.productId),
    ]
);

export type SelectBillingTransaction = typeof billingTransactions.$inferSelect;
export type InsertBillingTransaction = typeof billingTransactions.$inferInsert;
