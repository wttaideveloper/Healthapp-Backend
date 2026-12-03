/**
 * Read-only check of the subscription pricing configuration against Stripe:
 *
 *   pnpm pricing:verify
 *
 * It reads the configured Stripe Prices (regular, and the temporary one when STRIPE_PRICE_ID_ANNUAL_TEMPORARY is set) and
 * compares each with the configured amount, currency and billing period. It retrieves Prices only: it creates, changes and
 * charges nothing, and prints no key. Run it before switching temporary pricing on. See docs/DYNAMIC_PRICING.md.
 */
import Stripe from "stripe";

import { env } from "../src/config/env";
import { readPricingSettings, resolveSubscriptionPricing } from "../src/modules/pricing/pricing.config";
import { verifyConfiguredPrices } from "../src/modules/pricing/pricing.stripe";

async function main() {
    const key = env.STRIPE_SECRET_KEY;
    if (!key) {
        console.error("STRIPE_SECRET_KEY is not set.");
        process.exit(1);
    }

    // Resolved as if temporary pricing were on, so its Price can be checked before the switch is turned on.
    const pricing = resolveSubscriptionPricing({ ...readPricingSettings(), temporaryEnabled: "true" });
    for (const problem of pricing.problems) console.log(`CONFIG  ${problem}`);

    const checks = await verifyConfiguredPrices(new Stripe(key), pricing);
    let failed = pricing.problems.length > 0 && !pricing.temporary;
    for (const check of checks) {
        const label = `${check.which.padEnd(9)} ${check.priceId ?? "(not set)"}  expects ${(check.expectedAmountMinor / 100).toFixed(2)} USD per year`;
        if (check.problems.length === 0) {
            console.log(`OK      ${label}`);
        } else {
            failed = true;
            console.log(`PROBLEM ${label}`);
            for (const problem of check.problems) console.log(`          - ${problem}`);
        }
    }
    if (!pricing.temporary) console.log("NOTE    No temporary Price is configured, so only the regular Price was checked.");
    process.exit(failed ? 1 : 0);
}

main().catch((error) => {
    console.error("Could not read prices from Stripe:", error instanceof Error ? error.message : String(error));
    process.exit(1);
});
