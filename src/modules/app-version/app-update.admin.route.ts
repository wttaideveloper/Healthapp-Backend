import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import z from "zod";

import type { SelectAppUpdateAnnouncement } from "@db/schema";
import { auditActorFromRequest } from "@modules/audit/audit.service";

import {
    createDraft,
    getAnnouncement,
    listAnnouncementHistory,
    listAnnouncements,
    publishAnnouncement,
    updateDraft,
    withdrawAnnouncement,
    type AnnouncementContext,
} from "./app-update.service";
import { ANNOUNCEMENT_STATUSES, NOTIFICATION_MODES, PLATFORMS_WITHOUT_REQUIRED_URL, UPDATE_TYPES } from "./app-update.validation";
import { APP_VERSION_PLATFORMS, appVersionPlatformSchema } from "./app-version.schema";
import { readAppVersionSettings } from "./app-version.service";

/**
 * Admin API for "App Updates": create a draft, edit it, publish it, withdraw it, and read the history.
 * Platform administrators only: every route authorizes on role `admin`. Nothing here is reachable without a valid admin token.
 *
 * Mounted at /api/v1/admin/app-updates. The apps read the result through the public GET /api/v1/app-version/:platform.
 */

const idParams = z.object({ id: z.string().uuid() });

// Types and lengths only. Versions and links are judged by validateAnnouncement, which answers with a message per field.
// `strictObject`: a request can never smuggle in a status, a timestamp or an author.
const announcementBody = z.strictObject({
    title: z.string().max(500),
    latestVersion: z.string().max(100),
    minimumSupportedVersion: z.string().max(100).nullable().optional(),
    platforms: z.array(appVersionPlatformSchema).max(APP_VERSION_PLATFORMS.length),
    releaseNotes: z.string().max(10_000).nullable().optional(),
    updateType: z.enum(UPDATE_TYPES),
    notificationMode: z.enum(NOTIFICATION_MODES).optional(),
    updateUrls: z.record(z.string(), z.string().max(4096)).nullable().optional(),
});
const announcementPatchBody = announcementBody.partial();

const listQuery = z.object({
    status: z.enum(ANNOUNCEMENT_STATUSES).optional(),
    platform: appVersionPlatformSchema.optional(),
    search: z.string().trim().max(100).optional(),
    page: z.coerce.number().int().min(1).max(100_000).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

const personSchema = z.object({ id: z.string().uuid().nullable(), email: z.string().nullable() });

const announcementSchema = z.object({
    id: z.string().uuid(),
    title: z.string(),
    latestVersion: z.string(),
    minimumSupportedVersion: z.string().nullable(),
    platforms: z.array(appVersionPlatformSchema),
    releaseNotes: z.string().nullable(),
    updateType: z.enum(UPDATE_TYPES),
    notificationMode: z.enum(NOTIFICATION_MODES),
    updateUrls: z.record(z.string(), z.string()),
    status: z.enum(ANNOUNCEMENT_STATUSES),
    createdBy: personSchema,
    publishedBy: personSchema.nullable(),
    withdrawnBy: personSchema.nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
    publishedAt: z.string().nullable(),
    withdrawnAt: z.string().nullable(),
});

const toIso = (value: Date | null): string | null => (value ? value.toISOString() : null);

function announcementDto(row: SelectAppUpdateAnnouncement): z.infer<typeof announcementSchema> {
    return {
        id: row.id,
        title: row.title,
        latestVersion: row.latestVersion,
        minimumSupportedVersion: row.minimumSupportedVersion,
        platforms: row.platforms as z.infer<typeof announcementSchema>["platforms"],
        releaseNotes: row.releaseNotes,
        updateType: row.updateType as z.infer<typeof announcementSchema>["updateType"],
        notificationMode: row.notificationMode as z.infer<typeof announcementSchema>["notificationMode"],
        updateUrls: row.updateUrls ?? {},
        status: row.status as z.infer<typeof announcementSchema>["status"],
        createdBy: { id: row.createdByUserId, email: row.createdByEmail },
        publishedBy: row.publishedAt ? { id: row.publishedByUserId, email: row.publishedByEmail } : null,
        withdrawnBy: row.withdrawnAt ? { id: row.withdrawnByUserId, email: row.withdrawnByEmail } : null,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
        publishedAt: toIso(row.publishedAt),
        withdrawnAt: toIso(row.withdrawnAt),
    };
}

export const appUpdateAdminRoutes: FastifyPluginAsyncZod = async (app) => {
    const adminOnly = { preHandler: app.authorize(["admin"]) };
    const contextFor = (req: Parameters<typeof auditActorFromRequest>[0]): AnnouncementContext => ({
        db: app.db,
        log: req.log,
        actor: auditActorFromRequest(req),
    });

    app.get(
        "/options",
        {
            ...adminOnly,
            schema: { summary: "Platforms an update can target, and the link each one is usually sent to" },
        },
        async () => {
            const settings = readAppVersionSettings();
            return {
                platforms: APP_VERSION_PLATFORMS.map((id) => ({
                    id,
                    urlRequired: !PLATFORMS_WITHOUT_REQUIRED_URL.includes(id),
                    // What the configuration already sends this platform to, to pre-fill the form. Never required to be used.
                    defaultUpdateUrl: settings[id].updateUrl?.trim() || null,
                })),
            };
        }
    );

    app.get(
        "/",
        {
            ...adminOnly,
            schema: {
                summary: "List update announcements (filter, search, pagination), newest first",
                querystring: listQuery,
                response: {
                    200: z.object({ total: z.number().int(), page: z.number().int(), pageSize: z.number().int(), items: z.array(announcementSchema) }),
                },
            },
        },
        async (req) => {
            const result = await listAnnouncements(app.db, req.query);
            return { ...result, items: result.items.map(announcementDto) };
        }
    );

    app.get(
        "/:id",
        { ...adminOnly, schema: { summary: "One update announcement", params: idParams, response: { 200: announcementSchema } } },
        async (req) => announcementDto(await getAnnouncement(app.db, req.params.id))
    );

    app.get(
        "/:id/history",
        {
            ...adminOnly,
            schema: {
                summary: "Who created, edited, published or withdrew an announcement, oldest first",
                params: idParams,
                response: {
                    200: z.object({
                        items: z.array(
                            z.object({
                                id: z.string().uuid(),
                                action: z.string(),
                                actorEmail: z.string().nullable(),
                                result: z.string(),
                                metadata: z.unknown().nullable(),
                                createdAt: z.string(),
                            })
                        ),
                    }),
                },
            },
        },
        async (req) => {
            const rows = await listAnnouncementHistory(app.db, req.params.id);
            return { items: rows.map((row) => ({ ...row, createdAt: row.createdAt.toISOString() })) };
        }
    );

    app.post(
        "/",
        {
            ...adminOnly,
            schema: { summary: "Create a draft update announcement", body: announcementBody, response: { 201: announcementSchema } },
        },
        async (req, reply) => {
            const row = await createDraft(contextFor(req), req.body);
            return reply.code(201).send(announcementDto(row));
        }
    );

    app.patch(
        "/:id",
        {
            ...adminOnly,
            schema: { summary: "Edit a draft (published and withdrawn announcements cannot be edited)", params: idParams, body: announcementPatchBody, response: { 200: announcementSchema } },
        },
        async (req) => announcementDto(await updateDraft(contextFor(req), req.params.id, req.body))
    );

    app.post(
        "/:id/publish",
        {
            ...adminOnly,
            schema: { summary: "Publish a draft: apps of the targeted platforms are told about it on their next check", params: idParams, response: { 200: announcementSchema } },
        },
        async (req) => announcementDto(await publishAnnouncement(contextFor(req), req.params.id))
    );

    app.post(
        "/:id/withdraw",
        {
            ...adminOnly,
            schema: { summary: "Withdraw a published announcement: apps stop being told about it", params: idParams, response: { 200: announcementSchema } },
        },
        async (req) => announcementDto(await withdrawAnnouncement(contextFor(req), req.params.id))
    );
};
