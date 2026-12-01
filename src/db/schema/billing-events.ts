import { jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

/**
 * One row per provider event (or audit record). (provider, event_id) is unique, so inserting the row inside the
 * same transaction as the state change makes webhook handling idempotent: a redelivery finds the row and does
 * nothing, and a failure rolls the row back so the provider's retry is processed.
 */
export const billingEvents = pgTable(
    "billing_events",
    {
        id: uuid("id").primaryKey().defaultRandom(),
        provider: text("provider").notNull(),
        eventId: text("event_id").notNull(),
        eventType: text("event_type").notNull(),
        processedAt: timestamp("processed_at", { withTimezone: true }).defaultNow().notNull(),
        payloadJson: jsonb("payload_json").notNull(),
        /** processed | ignored | stale | conflict | orphaned */
        status: text("status").default("processed").notNull(),
        /** Short machine-readable reason (never a secret or a receipt). */
        detail: text("detail"),
        /** The HealthAge account the event was applied to, when there is one. Not a foreign key. */
        userId: uuid("user_id"),
    },
    (table) => [
        uniqueIndex("billing_events_provider_event_id_unique").on(table.provider, table.eventId),
    ]
);

export type SelectBillingEvent = typeof billingEvents.$inferSelect;
export type InsertBillingEvent = typeof billingEvents.$inferInsert;
