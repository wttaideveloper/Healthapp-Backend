import { createHash, timingSafeEqual } from "node:crypto";

import type { FastifyRequest } from "fastify";
import { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import z from "zod";

import { env } from "@config/env";
import { ServiceUnavailableError, UnauthorizedError } from "@core/errors/http-errors";
import { processRevenueCatEvent, webhookBodySchema } from "./revenuecat.webhook";

export type RevenueCatWebhookOptions = {
    /** The exact Authorization header value RevenueCat is configured to send. Defaults to REVENUECAT_WEBHOOK_AUTH. */
    webhookAuth?: string | undefined;
    entitlementId?: string;
    acceptSandbox?: boolean;
};

/** Constant-time comparison that does not leak the secret's length. */
export function secretsMatch(provided: string | undefined, expected: string): boolean {
    if (!provided) return false;
    const digest = (value: string) => createHash("sha256").update(value).digest();
    return timingSafeEqual(digest(provided), digest(expected));
}

export const revenueCatWebhookRoutes: FastifyPluginAsyncZod<RevenueCatWebhookOptions> = async (app, options) => {
    const webhookAuth = "webhookAuth" in options ? options.webhookAuth : env.REVENUECAT_WEBHOOK_AUTH;
    const config = {
        entitlementId: options.entitlementId ?? env.REVENUECAT_ENTITLEMENT_ID,
        acceptSandbox: options.acceptSandbox ?? env.REVENUECAT_ACCEPT_SANDBOX === "true",
    };

    app.post(
        "/webhook",
        {
            // Authorization runs BEFORE the body is validated or read: an unauthenticated caller learns nothing about
            // the payload format and costs the server no database work.
            preValidation: async (req: FastifyRequest) => {
                if (!webhookAuth) {
                    // Fail closed. RevenueCat retries a 5xx, so events sent before the secret is configured are not lost.
                    throw new ServiceUnavailableError(
                        "REVENUECAT_WEBHOOK_NOT_CONFIGURED",
                        "RevenueCat webhook authorization is not configured"
                    );
                }
                const header = req.headers.authorization;
                if (!secretsMatch(typeof header === "string" ? header : undefined, webhookAuth)) {
                    // The header value is never logged.
                    req.log.warn("Rejected RevenueCat webhook: invalid authorization");
                    throw new UnauthorizedError("Invalid webhook authorization");
                }
            },
            schema: {
                summary: "RevenueCat webhook receiver",
                body: webhookBodySchema,
                response: {
                    200: z.object({
                        ok: z.literal(true),
                        result: z.enum(["processed", "duplicate", "ignored", "stale", "orphaned", "conflict"]),
                    }),
                },
            },
        },
        async (req) => {
            const event = req.body.event;

            // Resolves only after the database transaction has committed. Any failure throws -> 5xx -> RevenueCat retries.
            const outcome = await processRevenueCatEvent(app, event, config);

            req.log.info(
                { eventId: event.id, eventType: event.type, result: outcome.result, detail: outcome.detail },
                "RevenueCat webhook handled"
            );
            return { ok: true as const, result: outcome.result };
        }
    );
};
