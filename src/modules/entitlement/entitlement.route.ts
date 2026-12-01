import { createHash } from "node:crypto";

import { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import z from "zod";

import { ServiceUnavailableError } from "@core/errors/http-errors";
import { RevenueCatUnavailableError, syncUserEntitlement } from "@modules/revenuecat/revenuecat.sync";
import { getEntitlementState } from "./entitlement.service";

const entitlementResponseSchema = z.object({
    hasAccess: z.boolean(),
    source: z.enum(["workspace", "individual_iap", "individual_stripe"]).nullable(),
    expiresAt: z.string().datetime().nullable(),
    providerStatus: z.string().nullable(),
    autoRenewing: z.boolean().nullable(),
    workspace: z
        .object({
            id: z.string().uuid(),
            name: z.string(),
            role: z.string(),
            memberStatus: z.string(),
            plan: z.string(),
            seatLimit: z.number().int(),
            subscriptionStatus: z.string(),
        })
        .nullable(),
    individual: z
        .object({
            provider: z.enum(["revenuecat", "stripe"]),
            productId: z.string().nullable(),
            status: z.string().nullable(),
            verified: z.boolean(),
        })
        .nullable(),
});

/**
 * The ONLY thing the client says here is what the person just did. Everything else the app used to send (isActive,
 * expiryDate, productId, transaction ids, customerInfo, a user id) is read by nobody: a stricter schema would break
 * app versions already installed, so unknown fields are accepted and dropped.
 */
const revenuecatSyncBodySchema = z.object({
    action: z.enum(["purchase", "restore", "status_check"]).default("status_check"),
});

const verificationSchema = z.object({
    result: z.enum(["entitled", "claim_required", "no_active_entitlement"]),
    verifiedAt: z.string().datetime(),
});

/** Per account (token) as well as per address: a shared office address must not throttle everyone in it. */
const syncRateLimit = {
    rateLimit: {
        max: 20,
        timeWindow: "1 minute",
        keyGenerator: (req: { ip: string; headers: Record<string, unknown> }) =>
            `${req.ip}:${createHash("sha256")
                .update(String(req.headers.authorization ?? ""))
                .digest("hex")
                .slice(0, 24)}`,
    },
};

const VERIFICATION_RETRY_AFTER_SECONDS = 30;

export const entitlementRoutes: FastifyPluginAsyncZod = async (app) => {
    app.get(
        "/me",
        {
            preHandler: app.authenticate,
            schema: {
                summary: "Get unified access state for the current user",
                response: {
                    200: entitlementResponseSchema,
                },
            },
        },
        async (req) => {
            return getEntitlementState(app, req.authUser!.sub);
        }
    );

    app.post(
        "/revenuecat/sync",
        {
            preHandler: app.authenticate,
            config: syncRateLimit,
            schema: {
                summary: "Verify the signed-in user's App Store / Play Store subscription with RevenueCat and return their access",
                description:
                    "Identity comes from the access token. HealthAge asks RevenueCat about that account and ignores any status, " +
                    "expiry, transaction id or user id in the request body. Answers 409 when the purchase is linked to another " +
                    "account and 503 (retryable) when RevenueCat cannot be asked; neither changes anyone's access.",
                body: revenuecatSyncBodySchema,
                response: {
                    200: z.object({
                        ok: z.literal(true),
                        data: entitlementResponseSchema,
                        verification: verificationSchema,
                    }),
                    409: z.object({
                        code: z.literal("ENTITLEMENT_OWNED_BY_ANOTHER_USER"),
                        message: z.string(),
                    }),
                },
            },
        },
        async (req, reply) => {
            // Identity: the verified token. Never the body.
            const userId = req.authUser!.sub;
            const { action } = req.body;

            let outcome;
            try {
                outcome = await syncUserEntitlement(app, userId, action);
            } catch (error) {
                if (error instanceof RevenueCatUnavailableError) {
                    // Temporary verification error. Stored access is left exactly as it was: not granted on an unverified
                    // claim, not revoked because a provider was unreachable.
                    req.log.warn({ reason: error.reason }, "RevenueCat verification unavailable");
                    reply.header("Retry-After", String(VERIFICATION_RETRY_AFTER_SECONDS));
                    throw new ServiceUnavailableError(
                        "SUBSCRIPTION_VERIFICATION_UNAVAILABLE",
                        "We could not confirm your subscription right now. Your access has not changed. Please try again shortly.",
                        { retryable: error.retryable, retryAfterSeconds: VERIFICATION_RETRY_AFTER_SECONDS }
                    );
                }
                throw error;
            }

            if (outcome.kind === "conflict") {
                return reply.status(409).send({
                    code: "ENTITLEMENT_OWNED_BY_ANOTHER_USER" as const,
                    message: "This store subscription is already linked to another account.",
                });
            }

            return {
                ok: true as const,
                data: await getEntitlementState(app, userId),
                verification: outcome.verification,
            };
        }
    );
};
