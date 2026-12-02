import type Stripe from "stripe";

import { SUBSCRIPTION_CURRENCY, type SubscriptionPricing } from "./pricing.config";

/** Stripe's answer for a Price id that does not exist. */
const isMissingResource = (error: unknown): boolean =>
    typeof error === "object" && error !== null && (error as { code?: unknown }).code === "resource_missing";

/**
 * Compares a Stripe Price with what the pricing configuration says it charges. The displayed price and the charged price
 * come from two different places (this configuration and the Stripe Price), so before anyone is sent to pay the Price is
 * read back from Stripe: a Price that charges something else than what the apps display is never used.
 *
 * Returns what is wrong, in words that are safe to log (no key, no secret). Empty when the Price matches. Anything other
 * than "the Price does not exist" (Stripe unreachable, for example) is thrown, like any other Stripe call.
 */
export async function findStripePriceProblems(stripe: Stripe, priceId: string, expectedAmountMinor: number): Promise<string[]> {
    let price: Stripe.Price;
    try {
        price = await stripe.prices.retrieve(priceId);
    } catch (error) {
        if (isMissingResource(error)) return ["the Price does not exist in Stripe"];
        throw error;
    }

    const problems: string[] = [];
    if (!price.active) problems.push("the Price is archived in Stripe");
    if (price.currency?.toUpperCase() !== SUBSCRIPTION_CURRENCY) {
        problems.push(`the Price is in ${String(price.currency).toUpperCase()}, not ${SUBSCRIPTION_CURRENCY}`);
    }
    if (price.type !== "recurring" || price.recurring?.interval !== "year" || price.recurring.interval_count !== 1) {
        problems.push("the Price is not billed once a year");
    }
    if (price.unit_amount !== expectedAmountMinor) {
        problems.push(
            price.unit_amount === null
                ? `the Price has no fixed amount (configured: ${expectedAmountMinor} cents)`
                : `the Price charges ${price.unit_amount} cents but the configuration says ${expectedAmountMinor}`
        );
    }
    return problems;
}

export type PriceCheck = {
    which: "regular" | "temporary";
    /** The Stripe Price id that was read (not a secret). null when none is configured. */
    priceId: string | null;
    expectedAmountMinor: number;
    problems: string[];
};

/**
 * Reads the configured Stripe Prices back from Stripe and compares them with the configured amounts. Read-only: it
 * retrieves Prices and changes nothing. `pricing` should be resolved with temporary pricing switched on, so the temporary
 * Price can be checked before the switch is turned on for real (see scripts/verify-pricing.ts).
 */
export async function verifyConfiguredPrices(stripe: Stripe, pricing: SubscriptionPricing): Promise<PriceCheck[]> {
    const wanted: Array<{ which: PriceCheck["which"]; priceId: string | null; amountMinor: number }> = [
        { which: "regular", priceId: pricing.regular.stripePriceId, amountMinor: pricing.regular.amountMinor },
    ];
    if (pricing.temporary) {
        wanted.push({ which: "temporary", priceId: pricing.temporary.stripePriceId, amountMinor: pricing.temporary.amountMinor });
    }

    const checks: PriceCheck[] = [];
    for (const { which, priceId, amountMinor } of wanted) {
        checks.push({
            which,
            priceId,
            expectedAmountMinor: amountMinor,
            problems: priceId ? await findStripePriceProblems(stripe, priceId, amountMinor) : ["no Stripe Price id is configured"],
        });
    }
    return checks;
}
