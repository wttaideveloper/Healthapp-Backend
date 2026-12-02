import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";

import type { SelectAppUpdateAnnouncement } from "@db/schema";

import { evaluateInstalledVersion, policyFromAnnouncement } from "./app-update.policy";
import { findPublishedForPlatform } from "./app-update.service";
import {
    appVersionParamsSchema,
    appVersionQuerySchema,
    appVersionResponseSchema,
    type AppVersionPlatform,
    type AppVersionResponse,
} from "./app-version.schema";
import { readAppVersionSettings, resolveAppVersionPolicies, type AppVersionPolicies } from "./app-version.service";

/**
 * Per IP. Clients ask at launch and when brought back to the foreground, so this leaves plenty of
 * headroom for many devices behind one shared network address.
 */
const appVersionRateLimit = { rateLimit: { max: 60, timeWindow: "1 minute" } };

/**
 * The answer is the same for everyone (no account, no credentials), so shared caches may keep it.
 * Short, because an administrator can withdraw an announcement at any moment: a withdrawn announcement
 * must stop reaching apps within about a minute, not minutes.
 */
export const APP_VERSION_CACHE_CONTROL = "public, max-age=60";

export type AppVersionRouteOptions = {
    /** Tests pass their own configuration; the server reads it from the environment. */
    policies?: AppVersionPolicies;
    /**
     * Finds the published announcement for a platform. Tests pass their own; the server reads the database. Without either
     * (no database registered) only the environment configuration is served.
     */
    findPublished?: (platform: AppVersionPlatform) => Promise<SelectAppUpdateAnnouncement | null>;
};

/**
 * Public and unauthenticated on purpose: an app must be able to ask before anyone signs in, and the
 * answer never depends on an account. It only reports the update information; whether to prompt for an
 * update or to block an unsupported version is decided by each client.
 *
 * Where the information comes from: the PUBLISHED announcement for the platform, if an administrator has published one in the
 * Admin Site (App Updates); otherwise the environment configuration (APP_VERSION_*). Withdrawing the announcement is therefore
 * all it takes to go back to the configuration. If the database cannot be read, the configuration is served: an update check
 * never fails because of the announcements, and never invents an update.
 */
export const appVersionRoutes: FastifyPluginAsyncZod<AppVersionRouteOptions> = async (app, options) => {
    // Resolved once at start-up, so an inconsistent configuration stops the server from starting.
    const policies = options.policies ?? resolveAppVersionPolicies(readAppVersionSettings());
    const findPublished =
        options.findPublished ?? (app.hasDecorator("db") ? (platform: AppVersionPlatform) => findPublishedForPlatform(app.db, platform) : null);

    app.get(
        "/:platform",
        {
            config: appVersionRateLimit,
            schema: {
                summary: "Latest and minimum supported app version for a platform",
                params: appVersionParamsSchema,
                querystring: appVersionQuerySchema,
                response: {
                    200: appVersionResponseSchema,
                },
            },
        },
        async (req, reply) => {
            reply.header("Cache-Control", APP_VERSION_CACHE_CONTROL);

            const { platform } = req.params;
            const environmentPolicy = policies[platform];
            let policy: AppVersionResponse = environmentPolicy;

            if (findPublished) {
                try {
                    const announcement = await findPublished(platform);
                    if (announcement) policy = policyFromAnnouncement(announcement, platform, environmentPolicy);
                } catch (error) {
                    req.log.warn({ err: error, platform }, "Could not read the published update announcement; serving the configured update information");
                }
            }

            const { version } = req.query;
            return version ? { ...policy, ...evaluateInstalledVersion(policy, version) } : policy;
        }
    );
};
