import { index, integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { timestamps } from "./timestamps";

/**
 * One row per historical RevenueCat backfill an administrator started: what ran, who started it, and what it did.
 * A partial unique index (see the migration) allows only one run in `running` at a time.
 */
export const rcBackfillRuns = pgTable(
    "rc_backfill_runs",
    {
        id: uuid("id").primaryKey().defaultRandom(),
        /** running | completed | partial | failed */
        status: text("status").notNull(),
        /** known_users | all_users */
        scope: text("scope").notNull(),
        triggeredByUserId: uuid("triggered_by_user_id"),
        triggeredByEmail: text("triggered_by_email"),
        startedAt: timestamp("started_at", { withTimezone: true }).defaultNow().notNull(),
        finishedAt: timestamp("finished_at", { withTimezone: true }),
        heartbeatAt: timestamp("heartbeat_at", { withTimezone: true }).defaultNow().notNull(),
        usersConsidered: integer("users_considered").default(0).notNull(),
        customersFetched: integer("customers_fetched").default(0).notNull(),
        subscriptionsApplied: integer("subscriptions_applied").default(0).notNull(),
        transactionsRecorded: integer("transactions_recorded").default(0).notNull(),
        unmatchedRecorded: integer("unmatched_recorded").default(0).notNull(),
        errorCount: integer("error_count").default(0).notNull(),
        /** A short, sanitised reason. Never a credential, a receipt or a raw provider response. */
        lastError: text("last_error"),
        ...timestamps,
    },
    (table) => [index("idx_rc_backfill_runs_started_at").on(table.startedAt)]
);

export type SelectRcBackfillRun = typeof rcBackfillRuns.$inferSelect;
