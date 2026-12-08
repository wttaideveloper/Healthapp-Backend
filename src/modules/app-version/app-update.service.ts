import { and, count, desc, eq, ilike, or, sql } from "drizzle-orm";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";

import { BadRequestError, ConflictError, NotFoundError } from "@core/errors/http-errors";
import { appUpdateAnnouncements, auditLogs, type SelectAppUpdateAnnouncement } from "@db/schema";
import {
    AUDIT_ACTIONS,
    AUDIT_TARGETS,
    buildAuditChangeSet,
    recordAuditEvent,
    type AuditAction,
    type AuditActor,
} from "@modules/audit/audit.service";

import type { AppVersionPlatform } from "./app-version.schema";
import {
    ANNOUNCEMENT_STATUSES,
    DEFAULT_NOTIFICATION_MODE,
    normalizePlatforms,
    normalizeUpdateUrls,
    validateAnnouncement,
    type AnnouncementFields,
    type AnnouncementStatus,
    type NotificationMode,
    type UpdateType,
} from "./app-update.validation";

/**
 * Update announcements: create, edit, publish, withdraw, and the lookup the public update check uses.
 * No request or response objects here; the routes translate. Every state change is audited in the same transaction.
 */

type Db = FastifyInstance["db"];

export type AnnouncementContext = {
    db: Db;
    log: FastifyBaseLogger;
    actor: AuditActor | null;
};

/** What an administrator sends. Versions and links are checked by validateAnnouncement, not by the request schema. */
export type AnnouncementInput = {
    title: string;
    latestVersion: string;
    minimumSupportedVersion?: string | null;
    platforms: AppVersionPlatform[];
    releaseNotes?: string | null;
    updateType: UpdateType;
    /** Optional: a client that does not know the setting gets the original behaviour (update_only). */
    notificationMode?: NotificationMode;
    updateUrls?: Partial<Record<string, string>> | null;
};

export type AnnouncementPatch = Partial<AnnouncementInput>;

const blankToNull = (value: string | null | undefined): string | null => {
    const trimmed = value?.trim();
    return trimmed ? trimmed : null;
};

/** The announcement as the validation rules see it. */
export function fieldsOf(input: AnnouncementInput | SelectAppUpdateAnnouncement): AnnouncementFields {
    const platforms = normalizePlatforms(input.platforms as AppVersionPlatform[]);
    return {
        title: input.title.trim(),
        latestVersion: input.latestVersion.trim(),
        minimumSupportedVersion: blankToNull(input.minimumSupportedVersion),
        platforms,
        releaseNotes: blankToNull(input.releaseNotes),
        updateType: input.updateType as UpdateType,
        notificationMode: (input.notificationMode as NotificationMode | undefined) ?? DEFAULT_NOTIFICATION_MODE,
        updateUrls: normalizeUpdateUrls(input.updateUrls, platforms),
    };
}

const invalid = (errors: Record<string, string>): never => {
    throw new BadRequestError("The update announcement is not valid.", { fields: errors });
};

const AUDIT_FIELDS = [
    "title",
    "latestVersion",
    "minimumSupportedVersion",
    "platforms",
    "releaseNotes",
    "updateType",
    "notificationMode",
    "updateUrls",
] as const;
type AuditedRow = Record<(typeof AUDIT_FIELDS)[number], unknown>;
const auditView = (fields: AnnouncementFields): AuditedRow => ({
    ...fields,
    platforms: fields.platforms.join(","),
    updateUrls: JSON.stringify(fields.updateUrls),
    // The notes can be long; the audit trail only needs to show that they changed.
    releaseNotes: fields.releaseNotes === null ? null : `${fields.releaseNotes.length} characters`,
});

const auditSummary = (row: SelectAppUpdateAnnouncement) => ({
    title: row.title,
    latestVersion: row.latestVersion,
    minimumSupportedVersion: row.minimumSupportedVersion,
    platforms: row.platforms,
    updateType: row.updateType,
    notificationMode: row.notificationMode,
});

async function audit(
    ctx: AnnouncementContext,
    tx: Pick<Db, "insert">,
    action: AuditAction,
    row: SelectAppUpdateAnnouncement,
    metadata: Record<string, unknown>
): Promise<void> {
    // Inside the transaction and not best-effort: an announcement that reaches every installed app is never changed
    // without a record of who did it.
    await recordAuditEvent(tx, ctx.log, {
        action,
        actor: ctx.actor,
        target: { type: AUDIT_TARGETS.APP_UPDATE, id: row.id, label: `${row.title} (${row.latestVersion})` },
        metadata,
        throwOnFailure: true,
    });
}

/* ------------------------------------------------------------------------------------------------------------- */
/* Reading                                                                                                        */
/* ------------------------------------------------------------------------------------------------------------- */

export async function getAnnouncement(db: Db, id: string): Promise<SelectAppUpdateAnnouncement> {
    const [row] = await db.select().from(appUpdateAnnouncements).where(eq(appUpdateAnnouncements.id, id)).limit(1);
    if (!row) throw new NotFoundError("Update announcement not found");
    return row;
}

export type AnnouncementListQuery = {
    status?: AnnouncementStatus;
    platform?: AppVersionPlatform;
    search?: string;
    page: number;
    pageSize: number;
};

export async function listAnnouncements(
    db: Db,
    query: AnnouncementListQuery
): Promise<{ total: number; page: number; pageSize: number; items: SelectAppUpdateAnnouncement[] }> {
    const search = query.search?.trim();
    const where = and(
        query.status ? eq(appUpdateAnnouncements.status, query.status) : undefined,
        query.platform ? sql`${appUpdateAnnouncements.platforms} @> ARRAY[${query.platform}]::text[]` : undefined,
        search
            ? or(
                  ilike(appUpdateAnnouncements.title, `%${escapeLike(search)}%`),
                  ilike(appUpdateAnnouncements.latestVersion, `%${escapeLike(search)}%`)
              )
            : undefined
    );

    const [{ total } = { total: 0 }] = await db.select({ total: count() }).from(appUpdateAnnouncements).where(where);
    const items = await db
        .select()
        .from(appUpdateAnnouncements)
        .where(where)
        .orderBy(desc(appUpdateAnnouncements.createdAt), desc(appUpdateAnnouncements.id))
        .limit(query.pageSize)
        .offset((query.page - 1) * query.pageSize);

    return { total: Number(total), page: query.page, pageSize: query.pageSize, items };
}

const escapeLike = (value: string): string => value.replace(/[\\%_]/g, (char) => `\\${char}`);

/** Who did what to one announcement, oldest first, from the audit trail. */
export async function listAnnouncementHistory(db: Db, id: string) {
    await getAnnouncement(db, id);
    return db
        .select({
            id: auditLogs.id,
            action: auditLogs.action,
            actorEmail: auditLogs.actorEmail,
            result: auditLogs.result,
            metadata: auditLogs.metadata,
            createdAt: auditLogs.createdAt,
        })
        .from(auditLogs)
        .where(and(eq(auditLogs.targetType, AUDIT_TARGETS.APP_UPDATE), eq(auditLogs.targetId, id)))
        .orderBy(auditLogs.createdAt)
        .limit(200);
}

/**
 * The announcement the public update check serves for a platform: the published one.
 * There is at most one (publishing refuses an overlap). Should that ever not hold, for instance after a manual change in the
 * database, the most recently published wins, and ties break on the id, so the answer is always the same one.
 */
export async function findPublishedForPlatform(db: Db, platform: AppVersionPlatform): Promise<SelectAppUpdateAnnouncement | null> {
    const [row] = await db
        .select()
        .from(appUpdateAnnouncements)
        .where(and(eq(appUpdateAnnouncements.status, "published"), sql`${appUpdateAnnouncements.platforms} @> ARRAY[${platform}]::text[]`))
        .orderBy(desc(appUpdateAnnouncements.publishedAt), desc(appUpdateAnnouncements.id))
        .limit(1);
    return row ?? null;
}

/* ------------------------------------------------------------------------------------------------------------- */
/* Writing                                                                                                        */
/* ------------------------------------------------------------------------------------------------------------- */

export async function createDraft(ctx: AnnouncementContext, input: AnnouncementInput): Promise<SelectAppUpdateAnnouncement> {
    const fields = fieldsOf(input);
    const errors = validateAnnouncement(fields);
    if (Object.keys(errors).length > 0) invalid(errors);

    return ctx.db.transaction(async (tx) => {
        const [row] = await tx
            .insert(appUpdateAnnouncements)
            .values({
                ...fields,
                status: "draft",
                createdByUserId: ctx.actor?.id ?? null,
                createdByEmail: ctx.actor?.email ?? null,
            })
            .returning();
        await audit(ctx, tx, AUDIT_ACTIONS.APP_UPDATE_CREATED, row!, auditSummary(row!));
        return row!;
    });
}

export async function updateDraft(ctx: AnnouncementContext, id: string, patch: AnnouncementPatch): Promise<SelectAppUpdateAnnouncement> {
    return ctx.db.transaction(async (tx) => {
        const [current] = await tx.select().from(appUpdateAnnouncements).where(eq(appUpdateAnnouncements.id, id)).for("update");
        if (!current) throw new NotFoundError("Update announcement not found");
        if (current.status !== "draft") {
            throw new ConflictError(`Only a draft can be edited; this announcement is ${current.status}.`, { code: "APP_UPDATE_NOT_DRAFT" });
        }

        const before = fieldsOf(current);
        const merged = fieldsOf({
            title: patch.title ?? current.title,
            latestVersion: patch.latestVersion ?? current.latestVersion,
            minimumSupportedVersion: patch.minimumSupportedVersion !== undefined ? patch.minimumSupportedVersion : current.minimumSupportedVersion,
            platforms: patch.platforms ?? (current.platforms as AppVersionPlatform[]),
            releaseNotes: patch.releaseNotes !== undefined ? patch.releaseNotes : current.releaseNotes,
            updateType: patch.updateType ?? (current.updateType as UpdateType),
            notificationMode: patch.notificationMode ?? (current.notificationMode as NotificationMode),
            updateUrls: patch.updateUrls !== undefined ? patch.updateUrls : current.updateUrls,
        });
        const errors = validateAnnouncement(merged);
        if (Object.keys(errors).length > 0) invalid(errors);

        const [row] = await tx
            .update(appUpdateAnnouncements)
            .set({ ...merged, updatedAt: new Date() })
            .where(eq(appUpdateAnnouncements.id, id))
            .returning();
        await audit(ctx, tx, AUDIT_ACTIONS.APP_UPDATE_UPDATED, row!, {
            changes: buildAuditChangeSet(auditView(before), auditView(merged), AUDIT_FIELDS),
        });
        return row!;
    });
}

/**
 * Publishes a draft. From this moment every app of the targeted platforms is told about it on its next update check.
 * One publication at a time (an advisory lock), and one published announcement per platform: a draft that overlaps a published
 * one is refused with the announcement in the way, so an administrator withdraws the old one on purpose.
 */
export async function publishAnnouncement(ctx: AnnouncementContext, id: string): Promise<SelectAppUpdateAnnouncement> {
    return ctx.db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('app_update_announcements:publish', 0))`);

        const [current] = await tx.select().from(appUpdateAnnouncements).where(eq(appUpdateAnnouncements.id, id)).for("update");
        if (!current) throw new NotFoundError("Update announcement not found");
        if (current.status !== "draft") {
            throw new ConflictError(`Only a draft can be published; this announcement is ${current.status}.`, { code: "APP_UPDATE_NOT_DRAFT" });
        }

        const fields = fieldsOf(current);
        const errors = validateAnnouncement(fields, { forPublish: true });
        if (Object.keys(errors).length > 0) invalid(errors);

        const overlapping = await tx
            .select()
            .from(appUpdateAnnouncements)
            .where(
                and(
                    eq(appUpdateAnnouncements.status, "published"),
                    sql`${appUpdateAnnouncements.platforms} && ARRAY[${sql.join(
                        fields.platforms.map((platform) => sql`${platform}`),
                        sql`, `
                    )}]::text[]`
                )
            );
        if (overlapping.length > 0) {
            throw new ConflictError(
                "Another update announcement is already published for the same platform. Withdraw it first.",
                {
                    code: "APP_UPDATE_PLATFORM_CONFLICT",
                    conflicts: overlapping.map((other) => ({
                        id: other.id,
                        title: other.title,
                        latestVersion: other.latestVersion,
                        platforms: other.platforms.filter((platform) => fields.platforms.includes(platform as AppVersionPlatform)),
                    })),
                }
            );
        }

        const now = new Date();
        const [row] = await tx
            .update(appUpdateAnnouncements)
            .set({
                status: "published",
                publishedAt: now,
                publishedByUserId: ctx.actor?.id ?? null,
                publishedByEmail: ctx.actor?.email ?? null,
                updatedAt: now,
            })
            .where(eq(appUpdateAnnouncements.id, id))
            .returning();
        await audit(ctx, tx, AUDIT_ACTIONS.APP_UPDATE_PUBLISHED, row!, auditSummary(row!));
        return row!;
    });
}

/** Takes a published announcement down: the apps are no longer told about it on their next check. */
export async function withdrawAnnouncement(ctx: AnnouncementContext, id: string): Promise<SelectAppUpdateAnnouncement> {
    return ctx.db.transaction(async (tx) => {
        const [current] = await tx.select().from(appUpdateAnnouncements).where(eq(appUpdateAnnouncements.id, id)).for("update");
        if (!current) throw new NotFoundError("Update announcement not found");
        if (current.status !== "published") {
            throw new ConflictError(`Only a published announcement can be withdrawn; this one is ${current.status}.`, {
                code: "APP_UPDATE_NOT_PUBLISHED",
            });
        }

        const now = new Date();
        const [row] = await tx
            .update(appUpdateAnnouncements)
            .set({
                status: "withdrawn",
                withdrawnAt: now,
                withdrawnByUserId: ctx.actor?.id ?? null,
                withdrawnByEmail: ctx.actor?.email ?? null,
                updatedAt: now,
            })
            .where(eq(appUpdateAnnouncements.id, id))
            .returning();
        await audit(ctx, tx, AUDIT_ACTIONS.APP_UPDATE_WITHDRAWN, row!, auditSummary(row!));
        return row!;
    });
}

export { ANNOUNCEMENT_STATUSES };
