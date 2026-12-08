import { index, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

import { timestamps } from "./timestamps";
import { users } from "./users";

/**
 * Update announcements an administrator publishes from the Admin Site ("App Updates").
 *
 * One row is one announcement: which versions, for which platforms, what the popup says and where "Update" leads.
 * The public update check (GET /api/v1/app-version/:platform) serves the PUBLISHED announcement of a platform instead of
 * the environment configuration, so publishing or withdrawing needs no deployment and no new app build.
 *
 * `platforms` holds the identifiers the apps already use (src/modules/app-version/app-version.schema.ts). The list is
 * repeated in the migration's CHECK constraint, so a typo can never be stored.
 * At most one published announcement may cover a platform; the service enforces that under an advisory lock.
 */
export const appUpdateAnnouncements = pgTable(
    "app_update_announcements",
    {
        id: uuid("id").primaryKey().defaultRandom(),

        title: text("title").notNull(),
        latestVersion: text("latest_version").notNull(),
        /** Only for a mandatory update: anyone below this version must update. null for an optional update. */
        minimumSupportedVersion: text("minimum_supported_version"),
        platforms: text("platforms").array().notNull(),
        releaseNotes: text("release_notes"),
        /** optional | mandatory */
        updateType: text("update_type").default("optional").notNull(),
        /** update_only | announce_to_all: who the apps show the popup to. */
        notificationMode: text("notification_mode").default("update_only").notNull(),
        /** { "<platform>": "https://..." } */
        updateUrls: jsonb("update_urls").$type<Record<string, string>>().default({}).notNull(),
        /** draft | published | withdrawn */
        status: text("status").default("draft").notNull(),

        // The accounts are kept as ids (set null if an account is ever deleted) and as emails, so the row stays readable.
        createdByUserId: uuid("created_by_user_id").references(() => users.id, { onDelete: "set null" }),
        createdByEmail: text("created_by_email"),
        publishedByUserId: uuid("published_by_user_id").references(() => users.id, { onDelete: "set null" }),
        publishedByEmail: text("published_by_email"),
        withdrawnByUserId: uuid("withdrawn_by_user_id").references(() => users.id, { onDelete: "set null" }),
        withdrawnByEmail: text("withdrawn_by_email"),

        publishedAt: timestamp("published_at", { withTimezone: true }),
        withdrawnAt: timestamp("withdrawn_at", { withTimezone: true }),
        ...timestamps,
    },
    (table) => [index("idx_app_update_announcements_status_created").on(table.status, table.createdAt)]
);

export type SelectAppUpdateAnnouncement = typeof appUpdateAnnouncements.$inferSelect;
export type InsertAppUpdateAnnouncement = typeof appUpdateAnnouncements.$inferInsert;
