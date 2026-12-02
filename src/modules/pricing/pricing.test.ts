import "../shopify/shopify.test-env";

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import Fastify from "fastify";
import { serializerCompiler, validatorCompiler } from "fastify-type-provider-zod";

import { env } from "@config/env";
import { errorHandlerPlugin } from "@plugins/error-handler.plugin";
import {
    DEFAULT_REGULAR_AMOUNT,
    parseAmountMinor,
    readPricingSettings,
    resolveSubscriptionPricing,
    toPublicPricing,
    type PricingSettings,
    type SubscriptionPricing,
} from "./pricing.config";
import { PRICING_CACHE_CONTROL, pricingRoutes } from "./pricing.route";

const REGULAR_ID = "price_regular_annual";
const TEMPORARY_ID = "price_temporary_annual";

const configured: PricingSettings = { regularPriceId: REGULAR_ID, temporaryPriceId: TEMPORARY_ID };
const resolve = (overrides: PricingSettings = {}) => resolveSubscriptionPricing({ ...configured, ...overrides });

async function buildApp(pricing: SubscriptionPricing) {
    const app = Fastify({ logger: false });
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    await app.register(errorHandlerPlugin);
    await app.register(pricingRoutes, { prefix: "/api/v1/pricing", pricing });
    await app.ready();
    return app;
}

describe("subscription pricing configuration", () => {
    it("charges and shows the regular $49 when temporary pricing is not switched on", () => {
        const pricing = resolve({ temporaryEnabled: "false" });
        assert.equal(pricing.promotionEnabled, false);
        assert.equal(pricing.active.amountMinor, 4900);
        assert.equal(pricing.active.stripePriceId, REGULAR_ID);
        assert.deepEqual(pricing.problems, []);
        assert.deepEqual(toPublicPricing(pricing), {
            productId: "healthage_pro",
            billingPeriod: "yearly",
            displayPrice: 49,
            currency: "USD",
            promotionEnabled: false,
            billingProvider: "stripe",
        });
    });

    it("is the regular price when nothing at all is configured about temporary pricing", () => {
        const pricing = resolveSubscriptionPricing({ regularPriceId: REGULAR_ID });
        assert.equal(pricing.promotionEnabled, false);
        assert.equal(pricing.active.amountMinor, 4900);
        assert.deepEqual(pricing.problems, []);
    });

    it("keeps the regular price while the switch is off, even though a temporary Price is configured", () => {
        for (const temporaryEnabled of [undefined, "", "false", "FALSE"]) {
            const pricing = resolve({ temporaryEnabled });
            assert.equal(pricing.active.stripePriceId, REGULAR_ID, String(temporaryEnabled));
            assert.equal(pricing.promotionEnabled, false);
            assert.equal(pricing.temporary, null, "the temporary Price is not even a candidate while it is off");
        }
    });

    it("charges and shows $1 with the temporary Price when the switch is on", () => {
        for (const temporaryEnabled of ["true", "TRUE", " true "]) {
            const pricing = resolve({ temporaryEnabled });
            assert.equal(pricing.promotionEnabled, true, temporaryEnabled);
            assert.equal(pricing.active.amountMinor, 100);
            assert.equal(pricing.active.stripePriceId, TEMPORARY_ID);
            assert.equal(pricing.regular.stripePriceId, REGULAR_ID, "the regular Price is untouched");
            assert.equal(toPublicPricing(pricing).displayPrice, 1);
            assert.equal(toPublicPricing(pricing).promotionEnabled, true);
        }
    });

    it("takes the amounts from configuration, to the cent", () => {
        const pricing = resolve({ temporaryEnabled: "true", regularAmount: "59", temporaryAmount: "0.99" });
        assert.equal(pricing.regular.amountMinor, 5900);
        assert.equal(pricing.active.amountMinor, 99);
        assert.equal(toPublicPricing(pricing).displayPrice, 0.99);
    });

    it("switches back to $49 when the switch is turned off again", () => {
        const settings = { temporaryEnabled: "true" };
        assert.equal(resolve(settings).active.amountMinor, 100);
        assert.equal(resolve({ temporaryEnabled: "false" }).active.amountMinor, 4900);
    });

    describe("a configuration that cannot be used never produces a price that cannot be charged", () => {
        it("falls back to the regular price when temporary pricing is on but its Stripe Price is not set", () => {
            const pricing = resolveSubscriptionPricing({ regularPriceId: REGULAR_ID, temporaryEnabled: "true" });
            assert.equal(pricing.promotionEnabled, false);
            assert.equal(pricing.active.amountMinor, 4900);
            assert.equal(pricing.active.stripePriceId, REGULAR_ID);
            assert.ok(pricing.problems.some((problem) => problem.includes("STRIPE_PRICE_ID_ANNUAL_TEMPORARY is not set")));
        });

        it("falls back to the regular price when the temporary amount is not an amount", () => {
            const pricing = resolve({ temporaryEnabled: "true", temporaryAmount: "one dollar" });
            assert.equal(pricing.promotionEnabled, false);
            assert.equal(pricing.active.amountMinor, 4900);
            assert.ok(pricing.problems.some((problem) => problem.includes("PRICING_ANNUAL_TEMPORARY_AMOUNT")));
        });

        it("falls back to the regular price when the temporary Price is the regular Price", () => {
            const pricing = resolve({ temporaryEnabled: "true", temporaryPriceId: REGULAR_ID });
            assert.equal(pricing.promotionEnabled, false);
            assert.equal(pricing.active.stripePriceId, REGULAR_ID);
            assert.ok(pricing.problems.some((problem) => problem.includes("same Price")));
        });

        it("keeps temporary pricing off for a switch that is neither true nor false", () => {
            for (const temporaryEnabled of ["yes", "1", "on", "enabled"]) {
                const pricing = resolve({ temporaryEnabled });
                assert.equal(pricing.promotionEnabled, false, temporaryEnabled);
                assert.equal(pricing.active.amountMinor, 4900);
                assert.ok(pricing.problems.some((problem) => problem.includes("PRICING_TEMPORARY_ENABLED")), temporaryEnabled);
            }
        });

        it("uses the default regular amount when the configured one is not an amount", () => {
            const pricing = resolve({ regularAmount: "forty-nine" });
            assert.equal(pricing.regular.amountMinor, parseAmountMinor(DEFAULT_REGULAR_AMOUNT));
            assert.ok(pricing.problems.some((problem) => problem.includes("PRICING_ANNUAL_REGULAR_AMOUNT")));
        });

        it("never reports a configured value, only variable names", () => {
            const pricing = resolve({
                temporaryEnabled: "maybe-secret-value",
                temporaryAmount: "secret-amount",
                regularAmount: "secret-regular",
            });
            for (const problem of pricing.problems) {
                assert.doesNotMatch(problem, /secret|maybe|price_/i, problem);
            }
        });

        it("reads the configuration from the environment names documented for operators", () => {
            const settings = readPricingSettings({
                ...env,
                PRICING_TEMPORARY_ENABLED: "true",
                PRICING_ANNUAL_REGULAR_AMOUNT: "49",
                PRICING_ANNUAL_TEMPORARY_AMOUNT: "1",
                STRIPE_PRICE_ID_ANNUAL: REGULAR_ID,
                STRIPE_PRICE_ID_ANNUAL_TEMPORARY: TEMPORARY_ID,
            });
            assert.deepEqual(settings, {
                temporaryEnabled: "true",
                regularAmount: "49",
                temporaryAmount: "1",
                regularPriceId: REGULAR_ID,
                temporaryPriceId: TEMPORARY_ID,
            });
            assert.equal(resolveSubscriptionPricing(settings).active.stripePriceId, TEMPORARY_ID);
        });
    });

    describe("parseAmountMinor", () => {
        it("reads dollars exactly, with no floating point", () => {
            assert.equal(parseAmountMinor("49"), 4900);
            assert.equal(parseAmountMinor("1"), 100);
            assert.equal(parseAmountMinor("0.99"), 99);
            assert.equal(parseAmountMinor("49.5"), 4950);
            assert.equal(parseAmountMinor("49.05"), 4905);
            assert.equal(parseAmountMinor(" 12.30 "), 1230);
            assert.equal(parseAmountMinor("0.1"), 10);
        });

        it("refuses anything that is not a positive amount of dollars and cents", () => {
            for (const bad of ["", "0", "0.00", "-1", "+1", "1,5", "$49", "49 USD", "49.999", "1e3", "049", ".5", "abc", "NaN", "1234567"]) {
                assert.equal(parseAmountMinor(bad), null, JSON.stringify(bad));
            }
            assert.equal(parseAmountMinor(undefined), null);
            assert.equal(parseAmountMinor(null), null);
        });
    });
});

describe("GET /api/v1/pricing/subscription", () => {
    const get = async (pricing: SubscriptionPricing, headers: Record<string, string> = {}) => {
        const app = await buildApp(pricing);
        try {
            return await app.inject({ method: "GET", url: "/api/v1/pricing/subscription", headers });
        } finally {
            await app.close();
        }
    };

    it("answers without authentication with the regular price when temporary pricing is off", async () => {
        const response = await get(resolve());
        assert.equal(response.statusCode, 200);
        assert.deepEqual(response.json(), {
            productId: "healthage_pro",
            billingPeriod: "yearly",
            displayPrice: 49,
            currency: "USD",
            promotionEnabled: false,
            billingProvider: "stripe",
        });
    });

    it("answers with the temporary price when it is on", async () => {
        const response = await get(resolve({ temporaryEnabled: "true" }));
        assert.equal(response.statusCode, 200);
        assert.equal(response.json().displayPrice, 1);
        assert.equal(response.json().promotionEnabled, true);
        assert.equal(response.json().currency, "USD");
    });

    it("is never cached, so a screen that opens after a change sees the new price", async () => {
        const response = await get(resolve());
        assert.equal(response.headers["cache-control"], PRICING_CACHE_CONTROL);
        assert.equal(PRICING_CACHE_CONTROL, "no-store");
    });

    it("exposes nothing but the public fields: no Stripe Price id, no key, no setting", async () => {
        for (const settings of [{}, { temporaryEnabled: "true" }]) {
            const response = await get(resolve(settings));
            assert.deepEqual(Object.keys(response.json()).sort(), [
                "billingPeriod",
                "billingProvider",
                "currency",
                "displayPrice",
                "productId",
                "promotionEnabled",
            ]);
            assert.doesNotMatch(response.body, /price_|sk_|whsec_|STRIPE|PRICING_/);
        }
    });

    it("still answers with the regular price when the temporary configuration is unusable", async () => {
        const response = await get(resolveSubscriptionPricing({ regularPriceId: REGULAR_ID, temporaryEnabled: "true" }));
        assert.equal(response.statusCode, 200);
        assert.equal(response.json().displayPrice, 49);
        assert.equal(response.json().promotionEnabled, false);
    });

    it("answers when nothing is configured at all (the default regular price)", async () => {
        const response = await get(resolveSubscriptionPricing({}));
        assert.equal(response.statusCode, 200);
        assert.equal(response.json().displayPrice, 49);
    });

    it("only reads: it does not accept a request body or a price from the query", async () => {
        const app = await buildApp(resolve());
        try {
            const post = await app.inject({ method: "POST", url: "/api/v1/pricing/subscription", payload: { displayPrice: 0.01 } });
            assert.equal(post.statusCode, 404);
            const withQuery = await app.inject({ method: "GET", url: "/api/v1/pricing/subscription?displayPrice=0.01&promotionEnabled=true" });
            assert.equal(withQuery.json().displayPrice, 49);
            assert.equal(withQuery.json().promotionEnabled, false);
        } finally {
            await app.close();
        }
    });
});
