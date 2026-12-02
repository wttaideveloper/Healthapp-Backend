import "../stripe/stripe.test-env";
import "../shopify/shopify.test-env";

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import {
    createBillingHarness,
    createFakeStripe,
    fakeStripePrice,
    signedStripeEvent,
    stripeSubscription,
    TEST_REGULAR_PRICE_ID,
    TEST_TEMPORARY_PRICE_ID,
    type BillingHarness,
} from "../revenuecat/revenuecat.test-env";
import { resolveSubscriptionPricing, type PricingSettings } from "./pricing.config";
import { verifyConfiguredPrices } from "./pricing.stripe";

const configured: PricingSettings = { regularPriceId: TEST_REGULAR_PRICE_ID, temporaryPriceId: TEST_TEMPORARY_PRICE_ID };

/** A server whose pricing is switched to temporary ($1) or left regular ($49). */
const harnessWith = (settings: PricingSettings = {}) =>
    createBillingHarness({ pricing: resolveSubscriptionPricing({ ...configured, ...settings }) });

const checkoutBody = (extra: Record<string, unknown> = {}) => ({
    successUrl: "https://app.example/ok",
    cancelUrl: "https://app.example/no",
    ...extra,
});

const checkout = (h: BillingHarness, user: { id: string; email: string } | null, extra: Record<string, unknown> = {}) =>
    h.request("POST", "/api/v1/stripe/checkout", user, checkoutBody(extra));

const sessionPrice = (h: BillingHarness, index = 0): string | undefined =>
    ((h.stripe.state.sessionsCreated[index] as Record<string, any> | undefined)?.line_items as Array<{ price: string }> | undefined)?.[0]?.price;

const nothingWasCreated = (h: BillingHarness) => {
    assert.equal(h.stripe.state.sessionsCreated.length, 0, "no checkout session");
    assert.equal(h.stripe.state.customersCreated.length, 0, "no Stripe customer");
};

describe("Stripe checkout with the regular price", () => {
    let h: BillingHarness;
    before(async () => {
        h = await harnessWith();
    });
    after(async () => {
        await h.close();
    });
    beforeEach(async () => {
        await h.reset();
    });

    it("selects the regular Price on the server, and the apps are told $49", async () => {
        const user = await h.createUser();
        const response = await checkout(h, user);
        assert.equal(response.statusCode, 200);
        assert.equal(sessionPrice(h), TEST_REGULAR_PRICE_ID);

        const shown = await h.request("GET", "/api/v1/pricing/subscription", null);
        assert.equal(shown.json().displayPrice, 49);
        assert.equal(shown.json().promotionEnabled, false);
    });

    it("sends Stripe a catalogue Price and a quantity, never an amount of its own", async () => {
        const user = await h.createUser();
        await checkout(h, user, { amount: 1, unit_amount: 1, price_data: { currency: "usd", unit_amount: 1, product: "prod_x" }, line_items: [{ price: "price_other" }] });
        const session = h.stripe.state.sessionsCreated[0] as Record<string, any>;
        assert.deepEqual(session.line_items, [{ price: TEST_REGULAR_PRICE_ID, quantity: 1 }]);
        assert.equal(session.mode, "subscription");
        assert.equal(JSON.stringify(session).includes("price_data"), false);
        assert.equal(JSON.stringify(session).includes("unit_amount"), false);
    });

    it("refuses the temporary Price while temporary pricing is off, even to someone who knows its id", async () => {
        const user = await h.createUser();
        const response = await checkout(h, user, { priceId: TEST_TEMPORARY_PRICE_ID });
        assert.equal(response.statusCode, 400);
        assert.equal(response.json().error.message, "Unknown price");
        nothingWasCreated(h);
    });

    it("refuses any other Price from the Stripe account", async () => {
        const user = await h.createUser();
        h.stripe.state.prices.set("price_cheap_other", fakeStripePrice("price_cheap_other", 100));
        const response = await checkout(h, user, { priceId: "price_cheap_other" });
        assert.equal(response.statusCode, 400);
        nothingWasCreated(h);
    });

    it("accepts the server's own Price when the client names it", async () => {
        const user = await h.createUser();
        const response = await checkout(h, user, { priceId: TEST_REGULAR_PRICE_ID });
        assert.equal(response.statusCode, 200);
        assert.equal(sessionPrice(h), TEST_REGULAR_PRICE_ID);
    });

    it("reports a price that changed after the screen was drawn instead of charging it unseen", async () => {
        const user = await h.createUser();
        const response = await checkout(h, user, { expectedDisplayPrice: 1 });
        assert.equal(response.statusCode, 409);
        const { error } = response.json();
        assert.equal(error.details.code, "PRICE_CHANGED");
        assert.equal(error.details.pricing.displayPrice, 49);
        nothingWasCreated(h);
    });

    it("goes ahead when the price the person saw is the price being charged", async () => {
        const user = await h.createUser();
        const response = await checkout(h, user, { expectedDisplayPrice: 49 });
        assert.equal(response.statusCode, 200);
        assert.equal(sessionPrice(h), TEST_REGULAR_PRICE_ID);
    });

    it("still works for clients that send no expected price (existing app versions)", async () => {
        const user = await h.createUser();
        assert.equal((await checkout(h, user)).statusCode, 200);
    });

    it("rejects a price that is not a positive number", async () => {
        const user = await h.createUser();
        for (const bad of [0, -49, "49", null]) {
            const response = await checkout(h, user, { expectedDisplayPrice: bad });
            assert.equal(response.statusCode, 400, JSON.stringify(bad));
        }
        nothingWasCreated(h);
    });

    it("still needs a signed-in account and still refuses a second subscription", async () => {
        assert.equal((await checkout(h, null)).statusCode, 401);

        const user = await h.createUser();
        await h.database.exec(
            `INSERT INTO store_entitlements (platform, store, original_transaction_id, expires_at, is_active, owner_user_id, status, last_verified_at)
             VALUES ('ios', 'app_store', 'ALREADY', now() + interval '10 days', true, '${user.id}', 'active', now())`
        );
        assert.equal((await checkout(h, user)).statusCode, 409);
        nothingWasCreated(h);
    });
});

describe("Stripe checkout with temporary pricing switched on", () => {
    let h: BillingHarness;
    before(async () => {
        h = await harnessWith({ temporaryEnabled: "true" });
    });
    after(async () => {
        await h.close();
    });
    beforeEach(async () => {
        await h.reset();
    });

    it("charges the temporary Price, and the apps are told $1", async () => {
        const user = await h.createUser();
        const response = await checkout(h, user);
        assert.equal(response.statusCode, 200);
        assert.equal(sessionPrice(h), TEST_TEMPORARY_PRICE_ID);

        const shown = await h.request("GET", "/api/v1/pricing/subscription", null);
        assert.equal(shown.json().displayPrice, 1);
        assert.equal(shown.json().promotionEnabled, true);
    });

    it("does not let the client fall back to the regular Price either", async () => {
        const user = await h.createUser();
        const response = await checkout(h, user, { priceId: TEST_REGULAR_PRICE_ID });
        assert.equal(response.statusCode, 400);
        nothingWasCreated(h);
    });

    it("sends a stale $49 screen back to be redrawn instead of charging $1 unseen", async () => {
        const user = await h.createUser();
        const stale = await checkout(h, user, { expectedDisplayPrice: 49 });
        assert.equal(stale.statusCode, 409);
        assert.equal(stale.json().error.details.pricing.displayPrice, 1);
        nothingWasCreated(h);

        const current = await checkout(h, user, { expectedDisplayPrice: 1 });
        assert.equal(current.statusCode, 200);
        assert.equal(sessionPrice(h), TEST_TEMPORARY_PRICE_ID);
    });

    it("grants Pro for a subscription on the temporary Price exactly as for the regular one (entitlement is not price based)", async () => {
        const user = await h.createUser();
        assert.equal((await checkout(h, user)).statusCode, 200);
        const [bound] = await h.database.rows<{ stripe_customer_id: string }>(
            `SELECT stripe_customer_id FROM stripe_customers WHERE user_id = '${user.id}'`
        );
        h.stripe.state.subscriptions.set(
            "sub_temp",
            stripeSubscription({ id: "sub_temp", customerId: bound!.stripe_customer_id, metadataUserId: user.id, priceId: TEST_TEMPORARY_PRICE_ID })
        );
        const { payload, signature } = signedStripeEvent(h.stripe.stripe, { type: "customer.subscription.created", object: { id: "sub_temp" } });
        const event = await h.app.inject({
            method: "POST",
            url: "/api/v1/stripe/webhook",
            headers: { "content-type": "application/json", "stripe-signature": signature },
            payload,
        });
        assert.equal(event.statusCode, 200);

        const me = await h.me(user);
        assert.equal(me.hasAccess, true);
        assert.equal(me.source, "individual_stripe");
        assert.equal(me.autoRenewing, true);
        const rows = await h.database.rows<{ price_id: string }>(`SELECT price_id FROM stripe_subscriptions`);
        assert.deepEqual(rows, [{ price_id: TEST_TEMPORARY_PRICE_ID }], "the Price that was paid is recorded");
    });
});

describe("Stripe checkout when temporary pricing cannot be used", () => {
    it("charges the regular Price and tells the apps $49 when the temporary Price id is missing", async () => {
        const h = await harnessWith({ temporaryEnabled: "true", temporaryPriceId: undefined });
        try {
            const user = await h.createUser();
            assert.equal((await checkout(h, user)).statusCode, 200);
            assert.equal(sessionPrice(h), TEST_REGULAR_PRICE_ID);
            const shown = await h.request("GET", "/api/v1/pricing/subscription", null);
            assert.equal(shown.json().displayPrice, 49, "never advertises a price it cannot charge");
            assert.equal(shown.json().promotionEnabled, false);
        } finally {
            await h.close();
        }
    });

    it("says checkout is not configured, creating nothing, when there is no regular Price id at all", async () => {
        const h = await harnessWith({ regularPriceId: undefined });
        try {
            const user = await h.createUser();
            const response = await checkout(h, user);
            assert.equal(response.statusCode, 400);
            assert.match(response.json().error.message, /Missing Stripe price id/);
            nothingWasCreated(h);
        } finally {
            await h.close();
        }
    });
});

describe("the displayed price and the Stripe Price must agree before anyone is sent to pay", () => {
    let h: BillingHarness;
    before(async () => {
        h = await harnessWith({ temporaryEnabled: "true" });
    });
    after(async () => {
        await h.close();
    });
    beforeEach(async () => {
        await h.reset();
    });

    const refused = async (what: string) => {
        const user = await h.createUser();
        const response = await checkout(h, user);
        assert.equal(response.statusCode, 503, what);
        assert.equal(response.json().error.code, "PRICING_MISCONFIGURED", what);
        assert.doesNotMatch(response.body, /price_|cents|Stripe Price/, "the answer to the app says nothing about the configuration");
        nothingWasCreated(h);
        assert.match(h.logs(), /does not match the pricing configuration/, "the operator can see why");
    };

    it("refuses when the temporary Stripe Price charges something else than the displayed $1", async () => {
        h.stripe.state.prices.set(TEST_TEMPORARY_PRICE_ID, fakeStripePrice(TEST_TEMPORARY_PRICE_ID, 4900));
        await refused("amount");
    });

    it("refuses when the Stripe Price is archived", async () => {
        h.stripe.state.prices.set(TEST_TEMPORARY_PRICE_ID, fakeStripePrice(TEST_TEMPORARY_PRICE_ID, 100, { active: false }));
        await refused("archived");
    });

    it("refuses when the Stripe Price does not exist (it still has to be created in Stripe)", async () => {
        h.stripe.state.prices.delete(TEST_TEMPORARY_PRICE_ID);
        await refused("missing");
    });

    it("refuses when the Stripe Price is in another currency", async () => {
        h.stripe.state.prices.set(TEST_TEMPORARY_PRICE_ID, fakeStripePrice(TEST_TEMPORARY_PRICE_ID, 100, { currency: "eur" }));
        await refused("currency");
    });

    it("refuses when the Stripe Price is monthly or one-time", async () => {
        h.stripe.state.prices.set(TEST_TEMPORARY_PRICE_ID, fakeStripePrice(TEST_TEMPORARY_PRICE_ID, 100, { recurring: { interval: "month", interval_count: 1 } }));
        await refused("monthly");
        h.stripe.state.prices.set(TEST_TEMPORARY_PRICE_ID, fakeStripePrice(TEST_TEMPORARY_PRICE_ID, 100, { type: "one_time", recurring: null }));
        await refused("one time");
    });

    it("refuses a Stripe Price without a fixed amount", async () => {
        h.stripe.state.prices.set(TEST_TEMPORARY_PRICE_ID, fakeStripePrice(TEST_TEMPORARY_PRICE_ID, null, { billing_scheme: "tiered" }));
        await refused("tiered");
    });

    it("also checks the regular Price, so a regular price that no longer matches is not charged silently", async () => {
        const regular = await harnessWith();
        try {
            regular.stripe.state.prices.set(TEST_REGULAR_PRICE_ID, fakeStripePrice(TEST_REGULAR_PRICE_ID, 5900));
            const user = await regular.createUser();
            const response = await checkout(regular, user);
            assert.equal(response.statusCode, 503);
            nothingWasCreated(regular);
        } finally {
            await regular.close();
        }
    });

    it("does not hide a Stripe outage as a pricing problem", async () => {
        h.stripe.state.down = true;
        const user = await h.createUser();
        const response = await checkout(h, user);
        assert.equal(response.statusCode, 500);
        assert.notEqual(response.json().error?.code, "PRICING_MISCONFIGURED");
    });
});

describe("pricing:verify (read-only check of the configured Stripe Prices)", () => {
    const withTemporaryOn = (settings: PricingSettings = {}) =>
        resolveSubscriptionPricing({ ...configured, ...settings, temporaryEnabled: "true" });

    it("passes when both Prices charge what the configuration says, even while the switch is off", async () => {
        const { stripe } = createFakeStripe();
        const checks = await verifyConfiguredPrices(stripe, withTemporaryOn());
        assert.deepEqual(checks.map((check) => [check.which, check.priceId, check.problems]), [
            ["regular", TEST_REGULAR_PRICE_ID, []],
            ["temporary", TEST_TEMPORARY_PRICE_ID, []],
        ]);
    });

    it("says what is wrong with a Price that does not match, and which Price it is", async () => {
        const { stripe, state } = createFakeStripe();
        state.prices.set(TEST_TEMPORARY_PRICE_ID, fakeStripePrice(TEST_TEMPORARY_PRICE_ID, 500));
        state.prices.delete(TEST_REGULAR_PRICE_ID);
        const checks = await verifyConfiguredPrices(stripe, withTemporaryOn());
        assert.match(checks[0]!.problems.join(" "), /does not exist/);
        assert.match(checks[1]!.problems.join(" "), /charges 500 cents but the configuration says 100/);
    });

    it("checks only the regular Price when no temporary Price is configured", async () => {
        const { stripe } = createFakeStripe();
        const checks = await verifyConfiguredPrices(stripe, withTemporaryOn({ temporaryPriceId: undefined }));
        assert.deepEqual(checks.map((check) => check.which), ["regular"]);
    });

    it("changes nothing in Stripe: it only retrieves Prices", async () => {
        const { stripe, state } = createFakeStripe();
        await verifyConfiguredPrices(stripe, withTemporaryOn());
        assert.equal(state.sessionsCreated.length, 0);
        assert.equal(state.customersCreated.length, 0);
    });
});
