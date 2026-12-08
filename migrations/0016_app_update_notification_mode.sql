-- Admin "App Updates": who an announcement is shown to.
--
--   update_only      (default) people whose installed version is below the latest version, as before
--   announce_to_all  everyone on the targeted platforms; people already on the latest version are shown the release notes
--
-- ADDITIVE ONLY: one column with a default on app_update_announcements. Every existing announcement becomes update_only,
-- which is what it already did. The previous application version never reads the column, and its inserts get the default
-- (rollback-safe).
--
-- ROLLBACK (roll the application code back FIRST; forgets which announcements were for everyone):
--   BEGIN;
--   ALTER TABLE "app_update_announcements" DROP COLUMN "notification_mode";
--   DELETE FROM "drizzle"."__drizzle_migrations" WHERE "created_at" = 1796774400000;
--   COMMIT;
ALTER TABLE "app_update_announcements" ADD COLUMN "notification_mode" text DEFAULT 'update_only' NOT NULL;--> statement-breakpoint
ALTER TABLE "app_update_announcements" ADD CONSTRAINT "app_update_announcements_notification_mode_check" CHECK ("notification_mode" IN ('update_only', 'announce_to_all'));
