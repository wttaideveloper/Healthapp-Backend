import type { SelectAppUpdateAnnouncement } from "@db/schema";

import { compareVersionStrings, isValidVersion, type UpdateType } from "./app-update.validation";
import type { AppVersionPlatform, AppVersionResponse } from "./app-version.schema";

/**
 * What the public update check tells an app for one platform, when an administrator's announcement is published for it.
 * Pure: the route fetches the announcement and the environment policy, this only combines them.
 */

/**
 * The announcement replaces the environment's answer for its platforms: its versions, notes, link and (for a mandatory update)
 * minimum. Nothing is mixed with the environment's values, so what an administrator sees in the Admin Site is what an app is told.
 *
 * - The minimum is only ever served for a MANDATORY update. An optional update is served without one, so no app can read
 *   it as "update required".
 * - A platform without a link of its own (the web app, which reloads) keeps the environment's link, if there is one.
 * - `releasedAt` is when it was published.
 * - `title`, `updateType` and `announcementId` are only present on an announcement. They are how an app tells an administrator's
 *   announcement from the environment's configuration.
 * - `notificationMode` is only present when the announcement is for everyone. It does not change the versions or the minimum:
 *   who must update is decided the same way in both modes.
 */
export function policyFromAnnouncement(
    row: SelectAppUpdateAnnouncement,
    platform: AppVersionPlatform,
    environmentPolicy: AppVersionResponse
): AppVersionResponse {
    const updateType = row.updateType as UpdateType;
    return {
        platform,
        latestVersion: row.latestVersion,
        minimumSupportedVersion: updateType === "mandatory" ? row.minimumSupportedVersion : null,
        updateUrl: row.updateUrls?.[platform] ?? environmentPolicy.updateUrl,
        releaseNotes: row.releaseNotes,
        releasedAt: row.publishedAt ? row.publishedAt.toISOString() : null,
        title: row.title,
        updateType,
        announcementId: row.id,
        ...(row.notificationMode === "announce_to_all" ? { notificationMode: "announce_to_all" as const } : {}),
    };
}

/**
 * Compares an installed version with a policy, for an app that asks the server to do it (`?version=`).
 *
 * - updateAvailable: the installed version is below the latest version.
 * - forceUpdate: the installed version is below the minimum supported version. Based on the MINIMUM, never merely on the
 *   latest: a version between the two is offered the update, not forced to take it.
 *
 * Anything that cannot be compared (no latest version, an invalid value) is "no update": the check fails open.
 */
export function evaluateInstalledVersion(
    policy: Pick<AppVersionResponse, "latestVersion" | "minimumSupportedVersion">,
    installedVersion: string
): { updateAvailable: boolean; forceUpdate: boolean } {
    if (!isValidVersion(installedVersion) || !isValidVersion(policy.latestVersion)) {
        return { updateAvailable: false, forceUpdate: false };
    }

    const usableMinimum =
        isValidVersion(policy.minimumSupportedVersion) && compareVersionStrings(policy.minimumSupportedVersion, policy.latestVersion) <= 0
            ? policy.minimumSupportedVersion
            : null;
    const belowMinimum = usableMinimum !== null && compareVersionStrings(installedVersion, usableMinimum) < 0;
    const belowLatest = compareVersionStrings(installedVersion, policy.latestVersion) < 0;

    return { updateAvailable: belowLatest || belowMinimum, forceUpdate: belowMinimum };
}
