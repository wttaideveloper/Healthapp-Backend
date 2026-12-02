import { index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { users } from "./users";
import { storeEntitlements } from "./store-entitlements";
import { timestamps } from "./timestamps";

/**
 * RevenueCat customers whose purchases cannot be tied to a HealthAge account (bought signed out, an id that is not an
 * account, or a customer first seen under an anonymous id). Kept for an administrator to review: never deleted and
 * never assigned automatically.
 */
export const rcUnmatchedCustomers = pgTable(
    "rc_unmatched_customers",
    {
        id: uuid("id").primaryKey().defaultRandom(),
        rcAppUserId: text("rc_app_user_id").notNull(),
        /** anonymous_id | unknown_account | anonymous_origin */
        reason: text("reason").notNull(),
        /** open | reviewed | ignored | matched */
        status: text("status").default("open").notNull(),
        /** webhook | backfill */
        source: text("source").notNull(),
        productId: text("product_id"),
        storeEntitlementId: uuid("store_entitlement_id").references(() => storeEntitlements.id, { onDelete: "set null" }),
        eventsCount: integer("events_count").default(1).notNull(),
        firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).defaultNow().notNull(),
        lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).defaultNow().notNull(),
        reviewNote: text("review_note"),
        reviewedByUserId: uuid("reviewed_by_user_id"),
        reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
        resolvedUserId: uuid("resolved_user_id").references(() => users.id, { onDelete: "set null" }),
        ...timestamps,
    },
    (table) => [
        uniqueIndex("rc_unmatched_customers_app_user_unique").on(table.rcAppUserId),
        index("idx_rc_unmatched_customers_status").on(table.status),
    ]
);

export type SelectRcUnmatchedCustomer = typeof rcUnmatchedCustomers.$inferSelect;
