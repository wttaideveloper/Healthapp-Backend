import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";

import { readPricingSettings, resolveSubscriptionPricing, toPublicPricing, type SubscriptionPricing } from "./pricing.config";
import { subscriptionPricingResponseSchema } from "./pricing.schema";

/** Per IP. A purchase screen asks each time it opens, so this leaves plenty of room for many devices on one network. */
const pricingRateLimit = { rateLimit: { max: 60, timeWindow: "1 minute" } };

/**
 * The price decides what a person is asked to pay, so it is never served from a cache: a screen that opens after the
 * configuration changed must see the new price.
 */
export const PRICING_CACHE_CONTROL = "no-store";

export type PricingRouteOptions = {
    /** Tests pass their own configuration; the server resolves it from the environment (the same way the checkout does). */
    pricing?: SubscriptionPricing;
};

/**
 * Public and unauthenticated on purpose: the app shows the price before anyone signs in. It reports the configured Stripe
 * price only. It never changes what is charged: the checkout selects its own Stripe Price on the server.
 */
export const pricingRoutes: FastifyPluginAsyncZod<PricingRouteOptions> = async (app, options) => {
    const pricing = options.pricing ?? resolveSubscriptionPricing(readPricingSettings());

    // Said once at start-up, so a wrong setting is seen in the logs instead of surfacing as a puzzling price.
    // Variable names only: never a value, never a key.
    if (pricing.problems.length > 0) {
        app.log.error({ problems: pricing.problems }, "Subscription pricing configuration problem");
    }
    if (pricing.promotionEnabled) {
        app.log.warn({ displayPrice: pricing.active.amountMinor / 100 }, "Temporary subscription pricing is ACTIVE for Stripe checkout");
    }

    const response = Object.freeze(toPublicPricing(pricing));

    app.get(
        "/subscription",
        {
            config: pricingRateLimit,
            schema: {
                summary: "Current annual subscription price for Stripe checkout",
                response: { 200: subscriptionPricingResponseSchema },
            },
        },
        async (_req, reply) => {
            reply.header("Cache-Control", PRICING_CACHE_CONTROL);
            return response;
        }
    );
};
