import { z } from "zod";

import { APP_VERSION_PATTERN } from "@config/env";

/**
 * Every platform that has its own build and update channel. Part of the public contract of
 * GET /api/v1/app-version/:platform: values may be added, never renamed or removed.
 */
export const APP_VERSION_PLATFORMS = [
    "android",
    "ios",
    "windows-store",
    "windows-direct",
    "macos",
    "web",
] as const;

export const appVersionPlatformSchema = z.enum(APP_VERSION_PLATFORMS);

export type AppVersionPlatform = z.infer<typeof appVersionPlatformSchema>;

export const appVersionParamsSchema = z.object({
    platform: appVersionPlatformSchema,
});

/**
 * Optional: an app that wants the server to compare versions sends the one it has installed (`build` is accepted and ignored:
 * versions here are MAJOR.MINOR.PATCH only, with no pre-release or build part). The apps shipped so far send neither.
 */
export const appVersionQuerySchema = z.object({
    version: z.string().regex(APP_VERSION_PATTERN, "Expected MAJOR.MINOR.PATCH, for example 1.0.3").optional(),
    build: z.string().max(40).optional(),
});

/**
 * Stable response contract for mobile and desktop clients. Every field is always present; null
 * means "not configured". Versions are MAJOR.MINOR.PATCH and `releasedAt` is an ISO 8601 UTC
 * date-time. The server never decides whether a client must update: each client compares its own
 * version with `latestVersion` and `minimumSupportedVersion`.
 */
export const appVersionResponseSchema = z.object({
    platform: appVersionPlatformSchema,
    latestVersion: z.string().nullable(),
    minimumSupportedVersion: z.string().nullable(),
    updateUrl: z.string().nullable(),
    releaseNotes: z.string().nullable(),
    releasedAt: z.string().nullable(),
    /**
     * Present only while an administrator's announcement is published for the platform (the environment configuration
     * has none of these): its title, whether it is "optional" or "mandatory", and its id.
     */
    title: z.string().optional(),
    updateType: z.enum(["optional", "mandatory"]).optional(),
    announcementId: z.string().uuid().optional(),
    /**
     * Present only for an announcement that is for EVERYONE, including people who already have `latestVersion`.
     * Absent means "update_only", so every other answer is exactly what it was before this field existed.
     */
    notificationMode: z.literal("announce_to_all").optional(),
    /** Present only when the request carried `version`: the server's comparison of that installed version. */
    updateAvailable: z.boolean().optional(),
    forceUpdate: z.boolean().optional(),
});

export type AppVersionResponse = z.infer<typeof appVersionResponseSchema>;
