import { APP_VERSION_PATTERN } from "@config/env";

import { APP_VERSION_PLATFORMS, type AppVersionPlatform } from "./app-version.schema";

/**
 * The rules an update announcement must satisfy. Pure (no database, no request), shared by the admin API and its tests.
 *
 * Drafts only need to be well formed; publishing needs them complete. Both go through `validateAnnouncement`, so there is one
 * definition of "valid".
 */

export const UPDATE_TYPES = ["optional", "mandatory"] as const;
export type UpdateType = (typeof UPDATE_TYPES)[number];

/**
 * Who the apps show an announcement to:
 *  - update_only      only people whose installed version is below the latest version (the original behaviour, and the default);
 *  - announce_to_all  everyone on the targeted platforms. People below the latest version are offered the update; people who
 *                     already have it are shown the release notes.
 * Neither changes who is REQUIRED to update: that is the update type and the minimum supported version.
 */
export const NOTIFICATION_MODES = ["update_only", "announce_to_all"] as const;
export type NotificationMode = (typeof NOTIFICATION_MODES)[number];
export const DEFAULT_NOTIFICATION_MODE: NotificationMode = "update_only";

export const ANNOUNCEMENT_STATUSES = ["draft", "published", "withdrawn"] as const;
export type AnnouncementStatus = (typeof ANNOUNCEMENT_STATUSES)[number];

export const MAX_TITLE_LENGTH = 120;
/** The same limit the environment configuration and the apps use for release notes. */
export const MAX_RELEASE_NOTES_LENGTH = 1000;
export const MAX_URL_LENGTH = 2048;

/**
 * Platforms whose update needs no link: the web app updates by reloading. Every other platform must say where its update is,
 * because an app that is told to update with nowhere to go is a dead end (and, for a mandatory update, a blocked person).
 */
export const PLATFORMS_WITHOUT_REQUIRED_URL: readonly AppVersionPlatform[] = ["web"];

export type AnnouncementFields = {
    title: string;
    latestVersion: string;
    minimumSupportedVersion: string | null;
    platforms: AppVersionPlatform[];
    releaseNotes: string | null;
    updateType: UpdateType;
    notificationMode: NotificationMode;
    updateUrls: Partial<Record<AppVersionPlatform, string>>;
};

/** Messages by field. `updateUrls.<platform>` for a single link. */
export type FieldErrors = Record<string, string>;

export const isUpdateType = (value: unknown): value is UpdateType => UPDATE_TYPES.includes(value as UpdateType);
export const isPlatform = (value: unknown): value is AppVersionPlatform => APP_VERSION_PLATFORMS.includes(value as AppVersionPlatform);

export function isValidVersion(value: unknown): value is string {
    return typeof value === "string" && APP_VERSION_PATTERN.test(value);
}

/** Negative, zero or positive as `a` is lower than, equal to or higher than `b`. Both must be valid versions; compares each part as a number. */
export function compareVersionStrings(a: string, b: string): number {
    const left = APP_VERSION_PATTERN.exec(a);
    const right = APP_VERSION_PATTERN.exec(b);
    if (!left || !right) throw new Error("compareVersionStrings expects MAJOR.MINOR.PATCH versions");
    return Number(left[1]) - Number(right[1]) || Number(left[2]) - Number(right[2]) || Number(left[3]) - Number(right[3]);
}

/**
 * A link the apps may open: https, a real host, no credentials, no whitespace or control characters, a sensible length.
 * Every other scheme (http, javascript, data, file, a store's own scheme) is refused. The apps check this again before opening.
 * Returns the problem, or null when the link is acceptable.
 */
export function urlProblem(value: unknown): string | null {
    if (typeof value !== "string" || value.trim() === "") return "Enter a link.";
    const url = value.trim();
    if (url.length > MAX_URL_LENGTH) return `The link is too long (at most ${MAX_URL_LENGTH} characters).`;
    if (/[\s\u0000-\u001f\u007f]/.test(url)) return "The link must not contain spaces or control characters.";

    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        return "Enter a full link that starts with https://.";
    }
    if (parsed.protocol !== "https:") return "The link must start with https://.";
    if (parsed.username !== "" || parsed.password !== "") return "The link must not contain a user name or password.";
    // A name with no dot ("localhost", "intranet") is not an address a customer's device can reach.
    if (!parsed.hostname.includes(".")) return "The link needs a full web address, for example apps.apple.com/...";
    return null;
}

/**
 * The official store pages the mobile apps send people to. An iOS or Android update link must be one of these, so a mistyped or
 * foreign link can never become the destination of an update (the apps check it again before opening it). The desktop channels
 * keep any plain https link: a Store page or a download page.
 */
export const OFFICIAL_STORE_HOSTS: Partial<Record<AppVersionPlatform, { hosts: readonly string[]; name: string }>> = {
    ios: { hosts: ["apps.apple.com", "itunes.apple.com"], name: "App Store" },
    android: { hosts: ["play.google.com"], name: "Google Play" },
};

/** The problem with a link for a platform that has an official store (a valid https link on the wrong site), or null. */
export function storeUrlProblem(platform: AppVersionPlatform, value: string): string | null {
    const store = OFFICIAL_STORE_HOSTS[platform];
    if (!store) return null;
    let host: string;
    try {
        const parsed = new URL(value.trim());
        // Exactly the store's own address: a lookalike (apps.apple.com.example.org), another port or a subdomain is refused.
        host = parsed.port === "" ? parsed.hostname.toLowerCase() : `${parsed.hostname.toLowerCase()}:${parsed.port}`;
    } catch {
        return null; // urlProblem already reports an unreadable link
    }
    return store.hosts.includes(host) ? null : `The ${platform === "ios" ? "iOS" : "Android"} update link must be a ${store.name} page (${store.hosts.join(" or ")}).`;
}

/**
 * Problems with the announcement's fields; an empty object means valid.
 *
 * `forPublish` adds what a PUBLISHED announcement needs and a draft may still lack: a link for every platform that needs one,
 * a minimum supported version for a mandatory update, and release notes for an announcement to everyone.
 */
export function validateAnnouncement(fields: AnnouncementFields, options: { forPublish?: boolean } = {}): FieldErrors {
    const errors: FieldErrors = {};
    const publish = options.forPublish === true;

    const title = fields.title.trim();
    if (title === "") errors.title = "Enter a title.";
    else if (title.length > MAX_TITLE_LENGTH) errors.title = `The title is too long (at most ${MAX_TITLE_LENGTH} characters).`;

    if (!isValidVersion(fields.latestVersion)) {
        errors.latestVersion = "Use the form MAJOR.MINOR.PATCH, for example 1.0.2.";
    }

    if (fields.platforms.length === 0) errors.platforms = "Choose at least one platform.";

    if (fields.releaseNotes !== null && fields.releaseNotes.length > MAX_RELEASE_NOTES_LENGTH) {
        errors.releaseNotes = `The release notes are too long (at most ${MAX_RELEASE_NOTES_LENGTH} characters).`;
    } else if (publish && fields.notificationMode === "announce_to_all" && fields.releaseNotes === null) {
        // The release notes are the whole message for someone who already has the latest version.
        errors.releaseNotes = "Enter the release notes: they are what people who already have this version are shown.";
    }

    if (fields.updateType === "optional") {
        // An optional update never blocks anyone, so there is no minimum to enforce. Refusing it (rather than ignoring it)
        // stops an administrator believing an old version is being cut off when it is not.
        if (fields.minimumSupportedVersion !== null) {
            errors.minimumSupportedVersion = "An optional update has no minimum version. Choose a mandatory update to require one.";
        }
    } else if (fields.minimumSupportedVersion === null) {
        if (publish) errors.minimumSupportedVersion = "A mandatory update needs a minimum supported version.";
    } else if (!isValidVersion(fields.minimumSupportedVersion)) {
        errors.minimumSupportedVersion = "Use the form MAJOR.MINOR.PATCH, for example 1.0.0.";
    } else if (isValidVersion(fields.latestVersion) && compareVersionStrings(fields.minimumSupportedVersion, fields.latestVersion) > 0) {
        errors.minimumSupportedVersion = "The minimum version cannot be higher than the latest version.";
    }

    for (const platform of fields.platforms) {
        const link = fields.updateUrls[platform];
        if (link === undefined || link.trim() === "") {
            if (publish && !PLATFORMS_WITHOUT_REQUIRED_URL.includes(platform)) {
                errors[`updateUrls.${platform}`] = "Enter the update link for this platform.";
            }
            continue;
        }
        const problem = urlProblem(link) ?? storeUrlProblem(platform, link);
        if (problem) errors[`updateUrls.${platform}`] = problem;
    }

    return errors;
}

/** The platforms in the order the apps list them, without duplicates. */
export function normalizePlatforms(platforms: readonly AppVersionPlatform[]): AppVersionPlatform[] {
    return APP_VERSION_PLATFORMS.filter((platform) => platforms.includes(platform));
}

/** Links for the selected platforms only, trimmed, with blank ones dropped. */
export function normalizeUpdateUrls(
    urls: Partial<Record<string, string>> | null | undefined,
    platforms: readonly AppVersionPlatform[]
): Partial<Record<AppVersionPlatform, string>> {
    const result: Partial<Record<AppVersionPlatform, string>> = {};
    for (const platform of platforms) {
        const value = urls?.[platform]?.trim();
        if (value) result[platform] = value;
    }
    return result;
}
