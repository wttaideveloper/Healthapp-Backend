import "./stripe.test-env";
import "../shopify/shopify.test-env";

import assert from "node:assert/strict";
import { before, describe, it } from "node:test";

import { settingValue } from "@config/setting-value";

import { resolveStripeSettings, readStripeSettingsSource, stripeStanding } from "./stripe.mode";

/*
 * The server's own reading of its environment, with comments left in it (some tools do not strip them). In its own file
 * because config/env.ts reads the environment once, when first imported.
 */

const EXISTING_SUBSCRIBER = "sub_1Ty7XVK5rUsU41YTW7nnUsxj";

Object.assign(process.env, {
    STRIPE_MODE: "live   # switched",
    STRIPE_SECRET_KEY: "sk_live_fake_for_tests # the live key",
    STRIPE_WEBHOOK_SECRET: "whsec_fake_for_tests\t# of the live endpoint",
    STRIPE_PRICE_ID_ANNUAL: "price_regular                # live, 49.00",
    STRIPE_PRICE_ID_ANNUAL_TEMPORARY: "price_temporary      # live, 1.00",
    PRICING_TEMPORARY_ENABLED: "false # keep off",
    PRICING_ANNUAL_REGULAR_AMOUNT: "# not set",
    STRIPE_TEST_ACCESS_SUBSCRIPTION_IDS: `${EXISTING_SUBSCRIBER}   # until 28 July 2027`,
    STRIPE_SUCCESS_URL: "https://ha.example.com/ok#paid  # comment",
    STRIPE_CANCEL_URL: "   # filled in later",
    STRIPE_BILLING_PORTAL_RETURN_URL: '"https://ha.example.com/back" # quoted',
    STRIPE_EXPECTED_ACCOUNT_ID: "acct_expected # live",
    STRIPE_EXPECTED_WEBHOOK_URL: "https://ha.example.com/api/v1/stripe/webhook # live",
    SMTP_PASS: "pass word # not a comment",
});

describe("a value written with a comment", () => {
    it("is read without it", () => {
        for (const [written, read] of [
            ["price_1", "price_1"],
            ["  price_1   # note", "price_1"],
            ["price_1\t#note", "price_1"],
            ["# only a note", ""],
            ["   ", ""],
            ['"price_1" # note', "price_1"],
            ["'price_1' # it's quoted", "price_1"],
            ['"a # b"', "a # b"],
            ["https://x.example/page#part", "https://x.example/page#part"],
            ["abc#def", "abc#def"],
        ]) {
            assert.equal(settingValue(written!), read, JSON.stringify(written));
        }
    });
});

describe("the server's Stripe and pricing settings with comments in the environment", () => {
    let env: (typeof import("@config/env"))["env"];
    before(async () => {
        ({ env } = await import("@config/env"));
    });

    it("are all clean", () => {
        assert.equal(env.STRIPE_SECRET_KEY, "sk_live_fake_for_tests");
        assert.equal(env.STRIPE_WEBHOOK_SECRET, "whsec_fake_for_tests");
        assert.equal(env.STRIPE_PRICE_ID_ANNUAL, "price_regular");
        assert.equal(env.STRIPE_PRICE_ID_ANNUAL_TEMPORARY, "price_temporary");
        assert.equal(env.PRICING_TEMPORARY_ENABLED, "false");
        assert.equal(env.PRICING_ANNUAL_REGULAR_AMOUNT, undefined);
        assert.equal(env.STRIPE_SUCCESS_URL, "https://ha.example.com/ok#paid");
        assert.equal(env.STRIPE_CANCEL_URL, undefined);
        assert.equal(env.STRIPE_BILLING_PORTAL_RETURN_URL, "https://ha.example.com/back");
        assert.equal(env.STRIPE_EXPECTED_ACCOUNT_ID, "acct_expected");
        assert.equal(env.STRIPE_EXPECTED_WEBHOOK_URL, "https://ha.example.com/api/v1/stripe/webhook");
    });

    it("leave other settings exactly as written", () => {
        assert.equal(env.SMTP_PASS, "pass word # not a comment");
    });

    it("give a live server with the listed subscriber and the regular price", async () => {
        const settings = resolveStripeSettings({ ...readStripeSettingsSource(), nodeEnv: "production" });
        assert.equal(settings.mode, "live");
        assert.equal(settings.keyProblem, null);
        assert.deepEqual(settings.problems, []);
        assert.deepEqual([...settings.testAccessSubscriptionIds], [EXISTING_SUBSCRIBER]);

        const { readPricingSettings, resolveSubscriptionPricing } = await import("@modules/pricing/pricing.config");
        const pricing = resolveSubscriptionPricing(readPricingSettings());
        assert.deepEqual(pricing.active, { amountMinor: 4900, stripePriceId: "price_regular" });
        assert.equal(pricing.promotionEnabled, false);
        assert.deepEqual(pricing.problems, []);
    });
});

describe("the existing Test subscriber, listed by id", () => {
    it("has access up to the stored period end of 28 July 2027 and not after it", async () => {
        const { isStripeSubscriptionActive } = await import("@modules/entitlement/entitlement.service");
        const settings = resolveStripeSettings({ nodeEnv: "production", testAccessSubscriptionIds: EXISTING_SUBSCRIBER });
        const periodEnd = new Date("2027-07-28T12:00:00Z");
        const row = { stripeSubscriptionId: EXISTING_SUBSCRIBER, currentPeriodEnd: periodEnd, payloadJson: { livemode: false } };

        assert.equal(stripeStanding(settings, row), "test_grant");
        assert.equal(isStripeSubscriptionActive("active", periodEnd, "active", new Date("2027-07-28T11:59:59Z")), true);
        assert.equal(isStripeSubscriptionActive("active", periodEnd, "active", new Date("2027-07-28T12:00:00Z")), false);
        assert.equal(stripeStanding(settings, { ...row, stripeSubscriptionId: "sub_someone_else" }), "excluded");
    });
});
