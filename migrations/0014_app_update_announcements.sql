-- Admin "App Updates": update announcements an administrator publishes and withdraws without a deployment.
--
-- ADDITIVE ONLY: one new table. No existing table or row changes, and the previous application version runs unchanged against
-- the migrated schema (rollback-safe: the old code never reads this table).
--
-- Rollback (only if the feature is being removed; it forgets every announcement):
--   BEGIN;
--   DROP TABLE "app_update_announcements";
--   DELETE FROM "drizzle"."__drizzle_migrations" WHERE "created_at" = 1796342400000;
--   COMMIT;

CREATE TABLE "app_update_announcements" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"title" text NOT NULL,
	"latest_version" text NOT NULL,
	"minimum_supported_version" text,
	"platforms" text[] NOT NULL,
	"release_notes" text,
	"update_type" text DEFAULT 'optional' NOT NULL,
	"update_urls" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"created_by_user_id" uuid,
	"created_by_email" text,
	"published_by_user_id" uuid,
	"published_by_email" text,
	"withdrawn_by_user_id" uuid,
	"withdrawn_by_email" text,
	"published_at" timestamp with time zone,
	"withdrawn_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "app_update_announcements_status_check" CHECK ("status" IN ('draft', 'published', 'withdrawn')),
	CONSTRAINT "app_update_announcements_type_check" CHECK ("update_type" IN ('optional', 'mandatory')),
	-- The platform identifiers the apps already use (src/modules/app-version/app-version.schema.ts).
	CONSTRAINT "app_update_announcements_platforms_check" CHECK (
		cardinality("platforms") >= 1
		AND "platforms" <@ ARRAY['android', 'ios', 'windows-store', 'windows-direct', 'macos', 'web']::text[]
	),
	-- A status never claims something its timestamps do not back up.
	CONSTRAINT "app_update_announcements_published_at_check" CHECK ("status" = 'draft' OR "published_at" IS NOT NULL),
	CONSTRAINT "app_update_announcements_withdrawn_at_check" CHECK ("status" <> 'withdrawn' OR "withdrawn_at" IS NOT NULL)
);--> statement-breakpoint
ALTER TABLE "app_update_announcements" ADD CONSTRAINT "app_update_announcements_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_update_announcements" ADD CONSTRAINT "app_update_announcements_published_by_user_id_users_id_fk" FOREIGN KEY ("published_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_update_announcements" ADD CONSTRAINT "app_update_announcements_withdrawn_by_user_id_users_id_fk" FOREIGN KEY ("withdrawn_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_app_update_announcements_status_created" ON "app_update_announcements" USING btree ("status","created_at");--> statement-breakpoint
-- The public update check reads the published announcement of one platform on every request.
CREATE INDEX "idx_app_update_announcements_published_platforms" ON "app_update_announcements" USING gin ("platforms") WHERE "status" = 'published';
