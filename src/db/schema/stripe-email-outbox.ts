import { sql } from "drizzle-orm";
import { check, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

import { users } from "./users";
import { timestamps } from "./timestamps";

/**
 * Emails owed for Stripe payments (migration 0015). A row is written inside the webhook's transaction, next to the
 * payment it confirms, and sent afterwards by the worker (src/modules/stripe/stripe.email-outbox.ts).
 *
 * (stripe_invoice_id, email_type) is unique, so one invoice can never queue the same email twice, however many events
 * report it.
 */
export const stripeEmailOutbox = pgTable(
    "stripe_email_outbox",
    {
        id: uuid("id").primaryKey().defaultRandom(),
        userId: uuid("user_id")
            .notNull()
            .references(() => users.id, { onDelete: "cascade" }),
        /** The account's registered address at the time of the payment. */
        recipientEmail: text("recipient_email").notNull(),
        stripeInvoiceId: text("stripe_invoice_id").notNull(),
        stripeSubscriptionId: text("stripe_subscription_id").notNull(),
        /** purchase_confirmation | renewal_confirmation */
        emailType: text("email_type").notNull(),
        /** What the email says, fixed when it was queued. */
        payloadJson: jsonb("payload_json").notNull(),
        /** pending | processing | sent | abandoned */
        status: text("status").default("pending").notNull(),
        attempts: integer("attempts").default(0).notNull(),
        nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
        /** A worker's lease. When it passes, another worker may take the email over. */
        lockedUntil: timestamp("locked_until", { withTimezone: true }),
        sentAt: timestamp("sent_at", { withTimezone: true }),
        lastError: text("last_error"),
        ...timestamps,
    },
    (table) => [
        uniqueIndex("stripe_email_outbox_invoice_type_unique").on(table.stripeInvoiceId, table.emailType),
        index("idx_stripe_email_outbox_open")
            .on(table.status, table.nextAttemptAt)
            .where(sql`${table.status} IN ('pending', 'processing')`),
        index("idx_stripe_email_outbox_user_id").on(table.userId),
        check("stripe_email_outbox_status_check", sql`${table.status} IN ('pending', 'processing', 'sent', 'abandoned')`),
        check("stripe_email_outbox_type_check", sql`${table.emailType} IN ('purchase_confirmation', 'renewal_confirmation')`),
    ]
);

export type SelectStripeEmailOutbox = typeof stripeEmailOutbox.$inferSelect;
export type InsertStripeEmailOutbox = typeof stripeEmailOutbox.$inferInsert;
