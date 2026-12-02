import { z } from "zod";

import { SUBSCRIPTION_BILLING_PERIOD, SUBSCRIPTION_CURRENCY, SUBSCRIPTION_PRODUCT_ID } from "./pricing.config";

/**
 * Public contract of GET /api/v1/pricing/subscription. Fields may be added, never renamed or removed.
 * `displayPrice` is in dollars. `billingProvider` says which checkout the price belongs to: it is the Stripe checkout
 * (web, Windows, macOS). Apple and Google purchases are charged at the store's own price, whatever this says.
 */
export const subscriptionPricingResponseSchema = z.object({
    productId: z.literal(SUBSCRIPTION_PRODUCT_ID),
    billingPeriod: z.literal(SUBSCRIPTION_BILLING_PERIOD),
    displayPrice: z.number().positive(),
    currency: z.literal(SUBSCRIPTION_CURRENCY),
    promotionEnabled: z.boolean(),
    billingProvider: z.literal("stripe"),
});

export type SubscriptionPricingResponse = z.infer<typeof subscriptionPricingResponseSchema>;
