import fp from "fastify-plugin";
import type { FastifyInstance } from "fastify";

import { env } from "@config/env";
import { createRevenueCatClient } from "@modules/revenuecat/revenuecat.api";

/**
 * Decorates the app with the RevenueCat verifier. The secret API key lives only in the server environment and is
 * never sent anywhere except to api.revenuecat.com (or REVENUECAT_API_BASE_URL).
 */
async function revenueCatPluginCore(app: FastifyInstance) {
    const verifier = createRevenueCatClient({
        secretApiKey: env.REVENUECAT_SECRET_API_KEY,
        baseUrl: env.REVENUECAT_API_BASE_URL,
        entitlementId: env.REVENUECAT_ENTITLEMENT_ID,
        acceptSandbox: env.REVENUECAT_ACCEPT_SANDBOX === "true",
        timeoutMs: env.REVENUECAT_API_TIMEOUT_MS,
    });

    app.decorate("revenueCat", verifier);

    if (!verifier.isConfigured()) {
        app.log.warn("REVENUECAT_SECRET_API_KEY is not set: App Store / Play Store purchases cannot be verified and sync requests will answer 503");
    }
    if (!env.REVENUECAT_WEBHOOK_AUTH) {
        app.log.warn("REVENUECAT_WEBHOOK_AUTH is not set: RevenueCat webhooks will be rejected with 503");
    }
}

export const revenueCatPlugin = fp(revenueCatPluginCore, {
    name: "revenuecat-plugin",
});
