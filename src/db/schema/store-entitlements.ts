import { boolean, index, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { users } from "./users";
import { timestamps } from "./timestamps";

/**
 * Ownership ledger for App Store / Play Store subscriptions.
 *
 * One row per store purchase chain, keyed by (store, original_transaction_id). `owner_user_id` is the HealthAge
 * account the purchase is bound to; NULL means "verified purchase nobody has claimed yet" (for example one made
 * while signed out). The owner is only ever set from a RevenueCat-verified observation and is never overwritten.
 *
 * `last_verified_at` is the RevenueCat clock of the newest verified observation applied to this row and is what
 * stops a late or replayed event from overwriting newer state. NULL means the row predates server-side
 * verification (it was reported by the client) and is only honoured until its own `expires_at`.
 */
export const storeEntitlements = pgTable(
    "store_entitlements",
    {
        id: uuid("id").primaryKey().defaultRandom(),
        platform: text("platform").notNull(),
        store: text("store").notNull(),
        originalTransactionId: text("original_transaction_id").notNull(),
        latestTransactionId: text("latest_transaction_id"),
        productId: text("product_id"),
        entitlementId: text("entitlement_id"),
        expiresAt: timestamp("expires_at", { withTimezone: true }),
        /** False once the purchase has ended for good (expired, refunded, revoked). Not "within its period". */
        isActive: boolean("is_active").default(false).notNull(),
        ownerUserId: uuid("owner_user_id").references(() => users.id, { onDelete: "set null" }),
        /** active | trialing | cancelled | grace_period | billing_issue | paused | expired | refunded | revoked */
        status: text("status").default("expired").notNull(),
        lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).defaultNow().notNull(),
        autoRenewing: boolean("auto_renewing").default(false).notNull(),
        gracePeriodExpiresAt: timestamp("grace_period_expires_at", { withTimezone: true }),
        revokedAt: timestamp("revoked_at", { withTimezone: true }),
        isSandbox: boolean("is_sandbox").default(false).notNull(),
        /** The RevenueCat App User ID the purchase was last observed under (an anonymous id for orphans). */
        rcAppUserId: text("rc_app_user_id"),
        lastVerifiedAt: timestamp("last_verified_at", { withTimezone: true }),
        /** revenuecat_webhook | revenuecat_api; NULL for rows reported by the client before verification existed. */
        lastVerifiedSource: text("last_verified_source"),
        ownerClaimedAt: timestamp("owner_claimed_at", { withTimezone: true }),
        /** When the purchase chain began (the first purchase), when the provider told us. NULL = not known. */
        purchasedAt: timestamp("purchased_at", { withTimezone: true }),
        /** When auto-renew was turned off. Access still runs to the end of the paid period. */
        cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
        ...timestamps,
    },
    (table) => [
        uniqueIndex("store_entitlements_store_original_tx_unique").on(table.store, table.originalTransactionId),
        index("idx_store_entitlements_owner_active_exp").on(table.ownerUserId, table.isActive, table.expiresAt),
        index("idx_store_entitlements_store_latest_tx").on(table.store, table.latestTransactionId),
    ]
);

export type SelectStoreEntitlement = typeof storeEntitlements.$inferSelect;
export type InsertStoreEntitlement = typeof storeEntitlements.$inferInsert;
