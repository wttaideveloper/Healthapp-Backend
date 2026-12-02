import { env } from "@config/env";

/**
 * Subscription pricing for the STRIPE checkout (the web app and the Windows / macOS desktop apps).
 *
 * One place decides both what the apps display and which Stripe Price is charged, so the two cannot drift apart:
 * the public pricing endpoint and the checkout route both read the same resolved configuration.
 *
 * Apple and Google in-app purchases are NOT covered. Those are charged at the price configured in App Store Connect /
 * Google Play (through RevenueCat), which nothing here can change. The apps show the store's own price on those platforms.
 */

/** The plan the apps sell. A logical plan id, not an Apple, Google, RevenueCat or Stripe product id. */
export const SUBSCRIPTION_PRODUCT_ID = "healthage_pro";
export const SUBSCRIPTION_BILLING_PERIOD = "yearly";
/** Amounts are held in cents, so this is a currency with two decimals. */
export const SUBSCRIPTION_CURRENCY = "USD";

/** Used when the matching variable is not set. */
export const DEFAULT_REGULAR_AMOUNT = "49";
export const DEFAULT_TEMPORARY_AMOUNT = "1";

/** Dollars: up to six whole digits and at most two decimals ("49", "1", "0.99"). No sign, no separators, no currency symbol. */
const AMOUNT_PATTERN = /^(0|[1-9]\d{0,5})(\.\d{1,2})?$/;

/** "49" -> 4900, "0.99" -> 99, "49.5" -> 4950. null for anything else, and for zero. Exact: no floating point. */
export function parseAmountMinor(text: string | undefined | null): number | null {
    if (typeof text !== "string") return null;
    const match = AMOUNT_PATTERN.exec(text.trim());
    if (!match) return null;
    const dollars = Number(match[1]);
    const cents = match[2] ? Number(match[2].slice(1).padEnd(2, "0")) : 0;
    const minor = dollars * 100 + cents;
    return minor > 0 ? minor : null;
}

/** A displayed amount (49, 0.99) as cents. */
export function displayPriceToMinor(displayPrice: number): number {
    return Math.round(displayPrice * 100);
}

/** The configuration as written in the environment. Every value is optional and none is trusted yet. */
export type PricingSettings = {
    temporaryEnabled?: string | undefined;
    regularAmount?: string | undefined;
    temporaryAmount?: string | undefined;
    /** STRIPE_PRICE_ID_ANNUAL */
    regularPriceId?: string | undefined;
    /** STRIPE_PRICE_ID_ANNUAL_TEMPORARY */
    temporaryPriceId?: string | undefined;
};

export function readPricingSettings(source: typeof env = env): PricingSettings {
    return {
        temporaryEnabled: source.PRICING_TEMPORARY_ENABLED,
        regularAmount: source.PRICING_ANNUAL_REGULAR_AMOUNT,
        temporaryAmount: source.PRICING_ANNUAL_TEMPORARY_AMOUNT,
        regularPriceId: source.STRIPE_PRICE_ID_ANNUAL,
        temporaryPriceId: source.STRIPE_PRICE_ID_ANNUAL_TEMPORARY,
    };
}

export type PricePoint = Readonly<{
    amountMinor: number;
    /** The Stripe Price charged for this amount. null when none is configured (checkout is then unavailable). */
    stripePriceId: string | null;
}>;

export type SubscriptionPricing = Readonly<{
    regular: PricePoint;
    /** Only set while temporary pricing is on AND usable. */
    temporary: PricePoint | null;
    /** What is shown and what is charged right now. */
    active: PricePoint;
    /** True only when the temporary price is the active one. */
    promotionEnabled: boolean;
    /** What was wrong with the configuration (variable names only, never values), for the start-up log. */
    problems: readonly string[];
}>;

/**
 * Works out the active price from the settings. Never throws, and never serves a price it cannot charge:
 * when temporary pricing is switched on but cannot be used (no Stripe Price for it, an amount that is not an amount,
 * the same Price as the regular one) the REGULAR price stays active and the reason is reported in `problems`.
 */
export function resolveSubscriptionPricing(settings: PricingSettings): SubscriptionPricing {
    const problems: string[] = [];
    const regularPriceId = settings.regularPriceId?.trim() || null;
    const temporaryPriceId = settings.temporaryPriceId?.trim() || null;

    let regularMinor = parseAmountMinor(settings.regularAmount ?? DEFAULT_REGULAR_AMOUNT);
    if (regularMinor === null) {
        problems.push(`PRICING_ANNUAL_REGULAR_AMOUNT is not a valid amount, so ${DEFAULT_REGULAR_AMOUNT} is used`);
        regularMinor = parseAmountMinor(DEFAULT_REGULAR_AMOUNT)!;
    }
    const regular: PricePoint = Object.freeze({ amountMinor: regularMinor, stripePriceId: regularPriceId });

    const switchValue = settings.temporaryEnabled?.trim().toLowerCase() ?? "";
    let wantsTemporary = false;
    if (switchValue === "true") {
        wantsTemporary = true;
    } else if (switchValue !== "" && switchValue !== "false") {
        problems.push('PRICING_TEMPORARY_ENABLED must be "true" or "false", so temporary pricing stays off');
    }

    const temporaryMinor = parseAmountMinor(settings.temporaryAmount ?? DEFAULT_TEMPORARY_AMOUNT);
    if (temporaryMinor === null && settings.temporaryAmount !== undefined) {
        problems.push("PRICING_ANNUAL_TEMPORARY_AMOUNT is not a valid amount");
    }

    let temporary: PricePoint | null = null;
    if (wantsTemporary) {
        const usable = [
            [temporaryPriceId !== null, "STRIPE_PRICE_ID_ANNUAL_TEMPORARY is not set"],
            [temporaryMinor !== null, "PRICING_ANNUAL_TEMPORARY_AMOUNT is not a valid amount"],
            [temporaryPriceId === null || temporaryPriceId !== regularPriceId, "STRIPE_PRICE_ID_ANNUAL_TEMPORARY is the same Price as STRIPE_PRICE_ID_ANNUAL"],
        ] as const;
        const blockers = usable.filter(([ok]) => !ok).map(([, message]) => message);
        if (blockers.length > 0) {
            for (const blocker of blockers) {
                if (!problems.includes(blocker)) problems.push(blocker);
            }
            problems.push("Temporary pricing is switched on but cannot be used, so the regular price is shown and charged");
        } else {
            temporary = Object.freeze({ amountMinor: temporaryMinor!, stripePriceId: temporaryPriceId });
        }
    }

    return Object.freeze({
        regular,
        temporary,
        active: temporary ?? regular,
        promotionEnabled: temporary !== null,
        problems: Object.freeze(problems),
    });
}

/** What GET /api/v1/pricing/subscription returns. Nothing here is secret: no Price id, no key, no configuration text. */
export type PublicSubscriptionPricing = {
    productId: typeof SUBSCRIPTION_PRODUCT_ID;
    billingPeriod: typeof SUBSCRIPTION_BILLING_PERIOD;
    /** In dollars (49, 1, 0.99). */
    displayPrice: number;
    currency: typeof SUBSCRIPTION_CURRENCY;
    promotionEnabled: boolean;
    /** Which checkout this price belongs to. Store purchases (Apple, Google) show the store's own price instead. */
    billingProvider: "stripe";
};

export function toPublicPricing(pricing: SubscriptionPricing): PublicSubscriptionPricing {
    return {
        productId: SUBSCRIPTION_PRODUCT_ID,
        billingPeriod: SUBSCRIPTION_BILLING_PERIOD,
        displayPrice: pricing.active.amountMinor / 100,
        currency: SUBSCRIPTION_CURRENCY,
        promotionEnabled: pricing.promotionEnabled,
        billingProvider: "stripe",
    };
}
