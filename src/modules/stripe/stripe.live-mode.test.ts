import "./stripe.test-env";
import "../shopify/shopify.test-env";

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

import Stripe from "stripe";

import { requirePremiumEntitlement } from "@modules/entitlement/entitlement.service";
import { resolveSubscriptionPricing } from "@modules/pricing/pricing.config";

import { applyStripeConfigFile } from "../../../scripts/stripe-config-file";
import {
    createBillingHarness,
    createFakeStripe,
    DAY,
    fakeStripePrice,
    signedStripeEvent,
    stripeSubscription,
    TEST_REGULAR_PRICE_ID,
    TEST_TEMPORARY_PRICE_ID,
    type BillingHarness,
} from "../revenuecat/revenuecat.test-env";
import { buildStripeMigrationReport } from "./stripe.migration-report";
import { keyModeOf, resolveStripeSettings, stripeStanding, type StripeSettings } from "./stripe.mode";
import { checkStripeReadiness, readinessSettings, redact, REQUIRED_WEBHOOK_EVENTS, type ReadinessInput, type ReadinessSettings } from "./stripe.readiness";

const EXISTING_TEST_SUB = "sub_test_existing";
const live = (testAccess = ""): StripeSettings => resolveStripeSettings({ nodeEnv: "production", testAccessSubscriptionIds: testAccess });

type User = { id: string; email: string };

const checkout = (h: BillingHarness, user: User) =>
    h.request("POST", "/api/v1/stripe/checkout", user, { successUrl: "https://app.example/ok", cancelUrl: "https://app.example/no" });
const portal = (h: BillingHarness, user: User) => h.request("POST", "/api/v1/stripe/portal", user, { returnUrl: "https://app.example/back" });

const customerRows = (h: BillingHarness, user?: User) =>
    h.database.rows<{ id: string; user_id: string; stripe_customer_id: string }>(
        `SELECT id, user_id, stripe_customer_id FROM stripe_customers ${user ? `WHERE user_id = '${user.id}'` : ""} ORDER BY stripe_customer_id`
    );
const subscriptionRows = (h: BillingHarness) =>
    h.database.rows<Record<string, any>>(`SELECT * FROM stripe_subscriptions ORDER BY stripe_subscription_id`);
const replacements = (h: BillingHarness) =>
    h.database.rows<{ target_id: string; metadata: Record<string, any> }>(
        `SELECT target_id, metadata FROM audit_logs WHERE action = 'billing.stripe_customer_replaced' ORDER BY created_at`
    );

/** A row as the old Test configuration left it: a customer, and optionally a subscription under it. */
async function storedCustomer(h: BillingHarness, user: User, customerId: string) {
    await h.database.exec(`INSERT INTO stripe_customers (user_id, stripe_customer_id) VALUES ('${user.id}', '${customerId}')`);
}
async function storedSubscription(
    h: BillingHarness,
    user: User,
    input: { id: string; customerId: string; livemode: boolean | null; status?: string; endsIn?: string | null }
) {
    const payload = input.livemode === null ? "NULL" : `'{"livemode": ${input.livemode}}'::jsonb`;
    const end = input.endsIn === null ? "NULL" : `now() + interval '${input.endsIn ?? "237 days"}'`;
    await h.database.exec(
        `INSERT INTO stripe_subscriptions (user_id, stripe_customer_id, stripe_subscription_id, price_id, status, provider_status, current_period_end, auto_renewing, payload_json, last_verified_at)
         VALUES ('${user.id}', '${input.customerId}', '${input.id}', 'price_test_annual', '${input.status ?? "active"}', '${input.status ?? "active"}', ${end}, true, ${payload}, now())`
    );
}
/** The existing production subscriber: a Test customer (unknown to the Live key) with an active Test subscription. */
async function existingTestSubscriber(h: BillingHarness, id = EXISTING_TEST_SUB): Promise<User> {
    const user = await h.createUser();
    const customerId = `cus_old_${id}`;
    await storedCustomer(h, user, customerId);
    await storedSubscription(h, user, { id, customerId, livemode: false });
    h.stripe.state.missingCustomers.add(customerId);
    return user;
}

const send = (h: BillingHarness, event: { type: string; object: unknown; livemode?: boolean }) => {
    const { payload, signature } = signedStripeEvent(h.stripe.stripe, event);
    return h.app.inject({ method: "POST", url: "/api/v1/stripe/webhook", headers: { "content-type": "application/json", "stripe-signature": signature }, payload });
};

/** Buys a Live subscription the way production would: checkout, then Stripe's Live webhook. */
async function buyLive(h: BillingHarness, user: User, subscriptionId = "sub_live_1", endsInMs = 365 * DAY) {
    assert.equal((await checkout(h, user)).statusCode, 200);
    const [row] = await customerRows(h, user);
    h.stripe.state.subscriptions.set(
        subscriptionId,
        stripeSubscription({ id: subscriptionId, customerId: row!.stripe_customer_id, metadataUserId: user.id, livemode: true, periodEndMs: Date.now() + endsInMs })
    );
    const response = await send(h, { type: "customer.subscription.created", object: { id: subscriptionId }, livemode: true });
    assert.equal(response.statusCode, 200, response.body);
}

/* ------------------------------------------------------------------------------------------------------------- */

describe("Stripe mode settings", () => {
    it("is live on a production server and test elsewhere, unless STRIPE_MODE says otherwise", () => {
        assert.equal(resolveStripeSettings({ nodeEnv: "production" }).mode, "live");
        assert.equal(resolveStripeSettings({ nodeEnv: "development" }).mode, "test");
        assert.equal(resolveStripeSettings({ nodeEnv: "test" }).mode, "test");
        assert.equal(resolveStripeSettings({ nodeEnv: "production", mode: " TEST " }).mode, "test");
        assert.equal(resolveStripeSettings({ nodeEnv: "development", mode: "live" }).mode, "live");
    });

    it("falls back to the safe default for a mode it does not understand, and says so", () => {
        const settings = resolveStripeSettings({ nodeEnv: "production", mode: "prod" });
        assert.equal(settings.mode, "live");
        assert.ok(settings.problems.some((problem) => problem.includes("STRIPE_MODE")));
    });

    it("recognises the mode of secret and restricted keys", () => {
        assert.equal(keyModeOf("sk_live_abc"), "live");
        assert.equal(keyModeOf("rk_live_abc"), "live");
        assert.equal(keyModeOf("sk_test_abc"), "test");
        assert.equal(keyModeOf("pk_live_abc"), null, "a publishable key is not a secret key");
        assert.equal(keyModeOf(undefined), null);
    });

    it("refuses a key that does not fit the mode, without ever repeating it", () => {
        for (const [source, fits] of [
            [{ nodeEnv: "production", secretKey: "sk_live_SECRETVALUE" }, true],
            [{ nodeEnv: "production", secretKey: "sk_test_SECRETVALUE" }, false],
            [{ nodeEnv: "production", mode: "test", secretKey: "sk_live_SECRETVALUE" }, false],
            [{ nodeEnv: "production", mode: "test", secretKey: "sk_test_SECRETVALUE" }, true],
            [{ nodeEnv: "production", secretKey: "something-SECRETVALUE" }, false],
        ] as const) {
            const settings = resolveStripeSettings(source);
            assert.equal(settings.keyProblem === null, fits, JSON.stringify(source));
            assert.doesNotMatch(settings.problems.join(" "), /SECRETVALUE/);
        }
    });

    it("flags a production server deliberately left in test mode", () => {
        assert.ok(resolveStripeSettings({ nodeEnv: "production", mode: "test" }).problems.some((problem) => /Test-mode subscriptions grant Pro/.test(problem)));
    });

    it("reads the list of test grants, ignoring anything that is not a subscription id", () => {
        const settings = resolveStripeSettings({ nodeEnv: "production", testAccessSubscriptionIds: " sub_a , cus_b ,, sub_c, *" });
        assert.deepEqual([...settings.testAccessSubscriptionIds], ["sub_a", "sub_c"]);
        assert.ok(settings.problems.some((problem) => problem.includes("STRIPE_TEST_ACCESS_SUBSCRIPTION_IDS")));
        assert.equal(resolveStripeSettings({ nodeEnv: "production" }).testAccessSubscriptionIds.size, 0, "empty unless set");
    });

    it("judges a stored subscription: live counts, test and unknown do not on a live server", () => {
        const row = (livemode: unknown, end: Date | null = new Date(Date.now() + DAY)) => ({ stripeSubscriptionId: "sub_x", currentPeriodEnd: end, payloadJson: { livemode } });
        assert.equal(stripeStanding(live(), row(true)), "normal");
        assert.equal(stripeStanding(live(), row(false)), "excluded");
        assert.equal(stripeStanding(live(), row(undefined)), "excluded");
        assert.equal(stripeStanding(live(), { stripeSubscriptionId: "sub_x", currentPeriodEnd: null, payloadJson: null }), "excluded");
        assert.equal(stripeStanding(live("sub_x"), row(false)), "test_grant");
        assert.equal(stripeStanding(live("sub_x"), row(false, null)), "excluded", "a grant without an end date would last for ever");
        assert.equal(stripeStanding(resolveStripeSettings({ nodeEnv: "test" }), row(false)), "normal");
    });
});

describe("entitlement on a live server", () => {
    let h: BillingHarness;
    before(async () => {
        h = await createBillingHarness({ stripe: live() });
    });
    after(async () => {
        await h.close();
    });
    beforeEach(async () => {
        await h.reset();
    });

    it("an active Test-mode subscription grants no Pro access, anywhere access is checked", async () => {
        const user = await existingTestSubscriber(h);
        const me = await h.me(user);
        assert.equal(me.hasAccess, false);
        assert.equal(me.source, null);
        await assert.rejects(requirePremiumEntitlement(h.app, user.id), /Premium access is required/);
    });

    it("a subscription that does not say whether it is live grants nothing either", async () => {
        const user = await h.createUser();
        await storedSubscription(h, user, { id: "sub_unknown", customerId: "cus_x", livemode: null });
        assert.equal((await h.me(user)).hasAccess, false);
    });

    it("a Live subscription grants Pro", async () => {
        const user = await h.createUser();
        await buyLive(h, user);
        const me = await h.me(user);
        assert.equal(me.hasAccess, true);
        assert.equal(me.source, "individual_stripe");
        assert.equal(me.autoRenewing, true);
        await requirePremiumEntitlement(h.app, user.id);
        assert.equal((await checkout(h, user)).statusCode, 409, "and it still prevents paying twice");
    });

    it("a Test subscription does not stand in the way of buying a real one", async () => {
        const user = await existingTestSubscriber(h);
        const response = await checkout(h, user);
        assert.equal(response.statusCode, 200, response.body);
    });

    it("leaves Apple and Google purchases untouched", async () => {
        for (const [platform, store] of [["ios", "app_store"], ["android", "play_store"]] as const) {
            const user = await existingTestSubscriber(h, `sub_test_${platform}`);
            await h.database.exec(
                `INSERT INTO store_entitlements (platform, store, original_transaction_id, expires_at, is_active, owner_user_id, status, last_verified_at)
                 VALUES ('${platform}', '${store}', 'tx_${platform}', now() + interval '10 days', true, '${user.id}', 'active', now())`
            );
            const me = await h.me(user);
            assert.equal(me.hasAccess, true, platform);
            assert.equal(me.source, "individual_iap", platform);
        }
    });

    it("leaves workspace and Shopify-provisioned access untouched", async () => {
        for (const billingSource of ["manual", "shopify"]) {
            const user = await existingTestSubscriber(h, `sub_test_${billingSource}`);
            const [workspace] = await h.database.rows<{ id: string }>(
                `INSERT INTO workspaces (name, owner_email, owner_user_id, seat_limit, status, subscription_status, billing_source)
                 VALUES ('Org ${billingSource}', '${user.email}', '${user.id}', 5, 'active', 'active', '${billingSource}') RETURNING id`
            );
            await h.database.exec(
                `INSERT INTO workspace_members (workspace_id, user_id, email, role, status) VALUES ('${workspace!.id}', '${user.id}', '${user.email}', 'owner', 'active')`
            );
            const me = await h.me(user);
            assert.equal(me.hasAccess, true, billingSource);
            assert.equal(me.source, "workspace", billingSource);
        }
    });

    it("keeps every stored subscription: nothing is deleted or rewritten by checking access", async () => {
        const user = await existingTestSubscriber(h);
        const before = await subscriptionRows(h);
        await h.me(user);
        await checkout(h, user);
        assert.deepEqual(await subscriptionRows(h), before);
    });

    it("tells the admin console the same thing: the Test subscription has no access", async () => {
        const admin = await h.createUser({ role: "admin" });
        await existingTestSubscriber(h);
        const buyer = await h.createUser();
        await buyLive(h, buyer);

        const list = (await h.request("GET", "/api/v1/admin/billing/subscriptions?sandbox=include&provider=stripe", admin)).json();
        const byId = Object.fromEntries(list.items.map((item: any) => [item.providerSubscriptionId, item.hasAccess]));
        assert.deepEqual(byId, { [EXISTING_TEST_SUB]: false, sub_live_1: true });
        const summary = (await h.request("GET", "/api/v1/admin/billing/summary?sandbox=include&provider=stripe", admin)).json();
        assert.equal(summary.subscriptions.total, 2);
        assert.equal(summary.subscriptions.active, 1);
    });
});

describe("the existing Test subscriber, listed as a test grant", () => {
    let h: BillingHarness;
    before(async () => {
        h = await createBillingHarness({ stripe: live(EXISTING_TEST_SUB) });
    });
    after(async () => {
        await h.close();
    });
    beforeEach(async () => {
        await h.reset();
    });

    it("keeps Pro until the stored period end, without claiming it renews", async () => {
        const user = await existingTestSubscriber(h);
        const [row] = await subscriptionRows(h);
        const me = await h.me(user);
        assert.equal(me.hasAccess, true);
        assert.equal(me.source, "individual_stripe");
        assert.equal(me.autoRenewing, false);
        assert.equal(Date.parse(me.expiresAt), new Date(row!.current_period_end).getTime());
        await requirePremiumEntitlement(h.app, user.id);
    });

    it("covers only the listed subscription", async () => {
        await existingTestSubscriber(h);
        const other = await existingTestSubscriber(h, "sub_test_not_listed");
        assert.equal((await h.me(other)).hasAccess, false);
    });

    it("ends with the period, and never lasts for ever", async () => {
        const user = await existingTestSubscriber(h);
        await h.database.exec(`UPDATE stripe_subscriptions SET current_period_end = now() - interval '1 minute'`);
        assert.equal((await h.me(user)).hasAccess, false);
        await h.database.exec(`UPDATE stripe_subscriptions SET current_period_end = NULL`);
        assert.equal((await h.me(user)).hasAccess, false);
    });

    it("can still buy a real subscription, which then takes over", async () => {
        const user = await existingTestSubscriber(h);
        await buyLive(h, user, "sub_live_upgrade", 30 * DAY);
        const me = await h.me(user);
        assert.equal(me.hasAccess, true);
        assert.equal(me.autoRenewing, true, "the real subscription, even though the test grant ends later");
        assert.ok(Date.parse(me.expiresAt) < Date.now() + 31 * DAY);
        assert.equal((await subscriptionRows(h)).length, 2, "the old record is kept");
        assert.equal((await checkout(h, user)).statusCode, 409);
    });

    it("shows in the admin console as having access", async () => {
        const admin = await h.createUser({ role: "admin" });
        await existingTestSubscriber(h);
        const list = (await h.request("GET", "/api/v1/admin/billing/subscriptions?sandbox=include&provider=stripe", admin)).json();
        assert.equal(list.items[0].hasAccess, true);
    });
});

describe("Stripe customers stored under the old Test configuration", () => {
    let h: BillingHarness;
    before(async () => {
        h = await createBillingHarness({ stripe: live() });
    });
    after(async () => {
        await h.close();
    });
    beforeEach(async () => {
        await h.reset();
    });

    const staleCustomer = async (customerId = "cus_old_1") => {
        const user = await h.createUser();
        await storedCustomer(h, user, customerId);
        h.stripe.state.missingCustomers.add(customerId);
        return user;
    };
    const sessionCustomer = (index = 0) => (h.stripe.state.sessionsCreated[index] as Record<string, any>).customer as string;

    it("are replaced at the next checkout: the same row now holds a new customer, and the old id is kept in the audit log", async () => {
        const user = await staleCustomer();
        const untouched = await staleCustomer("cus_old_2");
        const [before] = await customerRows(h, user);

        const response = await checkout(h, user);
        assert.equal(response.statusCode, 200, response.body);

        const rows = await customerRows(h, user);
        assert.equal(rows.length, 1);
        assert.equal(rows[0]!.id, before!.id, "updated in place, not deleted and re-inserted");
        assert.notEqual(rows[0]!.stripe_customer_id, "cus_old_1");
        assert.equal(sessionCustomer(), rows[0]!.stripe_customer_id);
        assert.equal((await customerRows(h, untouched))[0]!.stripe_customer_id, "cus_old_2", "nobody else's record is touched");

        const [entry] = await replacements(h);
        assert.equal(entry!.target_id, user.id);
        assert.deepEqual(entry!.metadata, { previousCustomerId: "cus_old_1", newCustomerId: rows[0]!.stripe_customer_id, reason: "missing", stripeMode: "live" });

        const options = h.stripe.state.customerCreateOptions.at(-1)!;
        assert.equal(options.idempotencyKey, `healthage-customer-${user.id}-replaces-cus_old_1`);
        assert.equal(options.timeout, 10_000);
    });

    it("are replaced when the billing portal is opened too", async () => {
        const user = await staleCustomer();
        const calls: string[] = [];
        (h.stripe.stripe as any).billingPortal = { sessions: { create: async (p: { customer: string }) => (calls.push(p.customer), { url: "https://billing.stripe.com/p/session/x" }) } };
        const response = await portal(h, user);
        assert.equal(response.statusCode, 200, response.body);
        assert.equal(calls[0], (await customerRows(h, user))[0]!.stripe_customer_id);
        assert.notEqual(calls[0], "cus_old_1");
    });

    it("are replaced when Stripe says the customer was deleted", async () => {
        const user = await h.createUser();
        await storedCustomer(h, user, "cus_deleted");
        h.stripe.state.deletedCustomers.add("cus_deleted");
        assert.equal((await checkout(h, user)).statusCode, 200);
        assert.equal((await replacements(h))[0]!.metadata.reason, "deleted");
    });

    it("are left alone while Stripe still knows them", async () => {
        const user = await h.createUser();
        await storedCustomer(h, user, "cus_fine");
        assert.equal((await checkout(h, user)).statusCode, 200);
        assert.equal(sessionCustomer(), "cus_fine");
        assert.equal(h.stripe.state.customersCreated.length, 0);
        assert.deepEqual(await replacements(h), []);
    });

    it("lead to exactly one new customer when requests arrive together", async () => {
        const user = await staleCustomer();
        // Force the race: no request is told the old customer is gone until all three have read the old binding.
        const fake = h.stripe.stripe as any;
        const retrieve = fake.customers.retrieve;
        const waiting: Array<() => void> = [];
        let asked = 0;
        fake.customers.retrieve = async (id: string) => {
            if (id === "cus_old_1") {
                await new Promise<void>((resolve) => {
                    waiting.push(resolve);
                    asked += 1;
                    const release = () => waiting.splice(0).forEach((go) => go());
                    if (asked === 3) release();
                    else setTimeout(release, 3_000).unref();
                });
            }
            return retrieve(id);
        };
        try {
            const responses = await Promise.all([checkout(h, user), checkout(h, user), checkout(h, user)]);
            assert.deepEqual(responses.map((r) => r.statusCode), [200, 200, 200]);
        } finally {
            fake.customers.retrieve = retrieve;
        }
        assert.equal(asked, 3, "all three really did see the old binding");
        assert.equal(h.stripe.state.customersCreated.length, 1);
        assert.equal(h.stripe.state.customerCreateOptions.length, 1, "only one request even asked Stripe to create");
        assert.equal((await customerRows(h, user)).length, 1);
        assert.equal(new Set(h.stripe.state.sessionsCreated.map((s: any) => s.customer)).size, 1);
        assert.equal((await replacements(h)).length, 1);
    });

    it("and an account with none gets exactly one too, when requests arrive together", async () => {
        const user = await h.createUser();
        const responses = await Promise.all([checkout(h, user), checkout(h, user)]);
        assert.deepEqual(responses.map((r) => r.statusCode), [200, 200]);
        assert.equal(h.stripe.state.customersCreated.length, 1);
        assert.equal((await customerRows(h, user)).length, 1);
        assert.deepEqual(await replacements(h), [], "a first customer replaces nothing");
    });

    it("keep the subscription history recorded under them", async () => {
        const user = await existingTestSubscriber(h);
        const before = await subscriptionRows(h);
        assert.equal((await checkout(h, user)).statusCode, 200);
        assert.deepEqual(await subscriptionRows(h), before);
    });

    it("are NOT replaced if a live subscription is still running under them: that points at the wrong key or account", async () => {
        for (const [id, livemode] of [["cus_live_a", true], ["cus_unknown_b", null]] as const) {
            const user = await staleCustomer(id);
            await storedSubscription(h, user, { id: `sub_${id}`, customerId: id, livemode });
            await h.database.exec(`UPDATE stripe_subscriptions SET status = 'past_due', provider_status = 'past_due' WHERE user_id = '${user.id}'`);
            const response = await checkout(h, user);
            assert.equal(response.statusCode, 503, id);
            assert.equal(response.json().error.code, "STRIPE_CUSTOMER_NEEDS_REVIEW");
            assert.equal((await customerRows(h, user))[0]!.stripe_customer_id, id);
        }
        assert.equal(h.stripe.state.customersCreated.length, 0);
        assert.deepEqual(await replacements(h), []);
    });

    it("are replaced once the live subscription under them is over", async () => {
        const user = await staleCustomer("cus_live_old");
        await storedSubscription(h, user, { id: "sub_ended", customerId: "cus_live_old", livemode: true, status: "canceled" });
        assert.equal((await checkout(h, user)).statusCode, 200);
        assert.equal((await replacements(h)).length, 1);
    });

    it("are not replaced because Stripe is unreachable", async () => {
        const user = await staleCustomer();
        h.stripe.state.down = true;
        const response = await checkout(h, user);
        assert.ok(response.statusCode >= 500);
        assert.equal((await customerRows(h, user))[0]!.stripe_customer_id, "cus_old_1");
        assert.equal(h.stripe.state.customersCreated.length, 0);
    });

    it("never show Stripe's own error text to the person", async () => {
        const user = await h.createUser();
        const fake = h.stripe.stripe as any;
        const original = fake.checkout;
        fake.checkout = {
            sessions: {
                create: async () => {
                    throw new Stripe.errors.StripeInvalidRequestError({
                        message: "No such price: 'price_secret'; a similar object exists in test mode, but a live mode key was used.",
                        type: "invalid_request_error",
                        code: "resource_missing",
                        statusCode: 400,
                    } as never);
                },
            },
        };
        try {
            const response = await checkout(h, user);
            assert.equal(response.statusCode, 503);
            assert.equal(response.json().error.code, "BILLING_PROVIDER_ERROR");
            assert.doesNotMatch(response.body, /price_secret|test mode|live mode/);
            assert.match(h.logs(), /Stripe request failed/);
        } finally {
            fake.checkout = original;
        }
    });
});

describe("webhooks and Stripe modes", () => {
    it("a live server records a Test event as ignored: no read from Stripe, no subscription, no access", async () => {
        const h = await createBillingHarness({ stripe: live() });
        try {
            const user = await h.createUser();
            assert.equal((await checkout(h, user)).statusCode, 200);
            const [row] = await customerRows(h, user);
            h.stripe.state.subscriptions.set("sub_t", stripeSubscription({ id: "sub_t", customerId: row!.stripe_customer_id, metadataUserId: user.id, livemode: false }));
            for (const livemode of [false, undefined]) {
                const response = await send(h, { type: "customer.subscription.created", object: { id: "sub_t" }, livemode });
                assert.equal(response.statusCode, 200);
            }
            assert.deepEqual(h.stripe.state.retrieveCalls, []);
            assert.deepEqual(await subscriptionRows(h), []);
            assert.equal((await h.me(user)).hasAccess, false);
            const events = await h.billingEvents("stripe");
            assert.deepEqual(events.map((event) => [event.status, event.detail]), [["ignored", "other_stripe_mode"], ["ignored", "other_stripe_mode"]]);
        } finally {
            await h.close();
        }
    });

    it("a test server ignores a Live event", async () => {
        const h = await createBillingHarness();
        try {
            const response = await send(h, { type: "customer.subscription.created", object: { id: "sub_l" }, livemode: true });
            assert.equal(response.statusCode, 200);
            assert.equal((await h.billingEvents("stripe"))[0]!.detail, "other_stripe_mode");
        } finally {
            await h.close();
        }
    });

    it("a server whose key does not fit its mode does no Stripe billing at all, and leaves other access working", async () => {
        const h = await createBillingHarness({ stripe: resolveStripeSettings({ nodeEnv: "production", secretKey: "sk_test_wrong_mode" }) });
        try {
            const user = await h.createUser();
            for (const response of [await checkout(h, user), await portal(h, user), await send(h, { type: "invoice.paid", object: {}, livemode: true })]) {
                assert.equal(response.statusCode, 503, response.body);
                assert.equal(response.json().error.code, "STRIPE_MISCONFIGURED");
            }
            assert.equal(h.stripe.state.customersCreated.length, 0);
            assert.equal(h.stripe.state.sessionsCreated.length, 0);
            assert.deepEqual(await h.billingEvents("stripe"), [], "nothing is marked handled, so Stripe delivers again");

            await h.database.exec(
                `INSERT INTO store_entitlements (platform, store, original_transaction_id, expires_at, is_active, owner_user_id, status, last_verified_at)
                 VALUES ('ios', 'app_store', 'tx', now() + interval '10 days', true, '${user.id}', 'active', now())`
            );
            assert.equal((await h.me(user)).hasAccess, true);
        } finally {
            await h.close();
        }
    });
});

/* ------------------------------------------------------------------------------------------------------------- */
/* The read-only tools                                                                                            */
/* ------------------------------------------------------------------------------------------------------------- */

type ReadyOverrides = {
    account?: Record<string, unknown>;
    endpoints?: Array<Record<string, unknown>>;
    portal?: Array<Record<string, unknown>>;
    settings?: Partial<ReadinessSettings>;
    pricing?: Partial<ReadinessSettings["pricing"]>;
    input?: Partial<ReadinessInput>;
    prices?: Array<Record<string, unknown>>;
};

const WEBHOOK_URL = "https://ha.example.com/api/v1/stripe/webhook";

const endpoint = (overrides: Record<string, unknown> = {}) => ({
    url: WEBHOOK_URL,
    livemode: true,
    status: "enabled",
    api_version: Stripe.API_VERSION,
    enabled_events: [...REQUIRED_WEBHOOK_EVENTS],
    ...overrides,
});

function fakeLiveAccount(overrides: ReadyOverrides = {}) {
    const { stripe, state } = createFakeStripe();
    state.prices.set(TEST_REGULAR_PRICE_ID, fakeStripePrice(TEST_REGULAR_PRICE_ID, 4900, { livemode: true }));
    state.prices.set(TEST_TEMPORARY_PRICE_ID, fakeStripePrice(TEST_TEMPORARY_PRICE_ID, 100, { livemode: true }));
    for (const price of overrides.prices ?? []) state.prices.set(price.id as string, price);
    const fake = stripe as any;
    fake.accounts = { retrieveCurrent: async () => overrides.account ?? { id: "acct_live", charges_enabled: true } };
    fake.webhookEndpoints = { list: async () => ({ data: overrides.endpoints ?? [endpoint()] }) };
    fake.billingPortal = { configurations: { list: async () => ({ data: overrides.portal ?? [{ is_default: true, active: true }] }) } };
    return { stripe, state };
}

async function readiness(overrides: ReadyOverrides = {}) {
    const { stripe, state } = fakeLiveAccount(overrides);
    const findings = await checkStripeReadiness({
        stripe,
        expectedMode: "live",
        settings: {
            nodeEnv: "production",
            mode: "live",
            secretKey: "sk_live_SECRETVALUE",
            webhookSecret: "whsec_SECRETVALUE",
            expectedAccountId: "acct_live",
            expectedWebhookUrl: WEBHOOK_URL,
            pricing: { regularPriceId: TEST_REGULAR_PRICE_ID, temporaryPriceId: TEST_TEMPORARY_PRICE_ID, temporaryEnabled: "false", ...overrides.pricing },
            successUrl: "https://ha.example.com/ok",
            cancelUrl: "https://ha.example.com/no",
            portalReturnUrl: "https://ha.example.com/back",
            ...overrides.settings,
        },
        sdkApiVersion: Stripe.API_VERSION,
        ...overrides.input,
    });
    return { findings, state };
}
const failures = (findings: Array<{ level: string; check: string; detail: string }>) => findings.filter((f) => f.level === "fail").map((f) => `${f.check}: ${f.detail}`);
const failureText = async (overrides: ReadyOverrides) => failures((await readiness(overrides)).findings).join("\n");

describe("the Live configuration check", () => {
    it("passes a complete Live configuration, saying that both Prices, the account and the address were confirmed", async () => {
        const { findings, state } = await readiness();
        assert.deepEqual(failures(findings), []);
        const ok = findings.filter((f) => f.level === "ok").map((f) => `${f.check}: ${f.detail}`).join("\n");
        assert.match(ok, /regular price price_test_annual: 49\.00 USD per year, live mode/);
        assert.match(ok, /temporary price price_test_temporary_one_dollar: 1\.00 USD per year, live mode/);
        assert.match(ok, /account: acct_live is the expected account/);
        assert.match(ok, /webhook https:\/\/ha\.example\.com\/api\/v1\/stripe\/webhook: has the expected address/);
        assert.match(ok, /temporary pricing: is off/);
        assert.equal(state.customersCreated.length + state.sessionsCreated.length, 0);
        assert.doesNotMatch(JSON.stringify(findings), /SECRETVALUE/);
    });

    it("fails a Test key, a test STRIPE_MODE or a missing signing secret", async () => {
        const text = await failureText({ settings: { secretKey: "sk_test_x", mode: "test", webhookSecret: undefined } });
        assert.match(text, /secret key: is a test-mode key/);
        assert.match(text, /STRIPE_MODE: resolves to test/);
        assert.match(text, /webhook signing secret/);
    });

    it("fails a setting the server would have to ignore", async () => {
        assert.match(await failureText({ settings: { mode: "lvie" } }), /setting: STRIPE_MODE must be "live" or "test"/);
        assert.match(await failureText({ settings: { testAccessSubscriptionIds: "sub_ok,oops" } }), /setting: STRIPE_TEST_ACCESS_SUBSCRIPTION_IDS has an entry/);
    });

    it("names the subscriptions that keep access", async () => {
        const { findings } = await readiness({ settings: { testAccessSubscriptionIds: "sub_1Ty7XVK5rUsU41YTW7nnUsxj" } });
        assert.match(findings.find((f) => f.check === "test access grants")!.detail, /sub_1Ty7XVK5rUsU41YTW7nnUsxj/);
    });

    it("fails another account, an unconfirmed account and an account that cannot charge yet", async () => {
        assert.match(await failureText({ account: { id: "acct_other", charges_enabled: true } }), /account: the key belongs to acct_other, not to the expected acct_live/);
        assert.match(await failureText({ settings: { expectedAccountId: undefined } }), /STRIPE_EXPECTED_ACCOUNT_ID is not set/);
        assert.match(await failureText({ account: { id: "acct_live", charges_enabled: false } }), /cannot take live charges/);
    });

    it("fails a webhook endpoint that is not at the expected production address", async () => {
        const elsewhere = endpoint({ url: "https://old-tunnel.example.net/api/v1/stripe/webhook" });
        assert.match(await failureText({ endpoints: [elsewhere] }), /no endpoint with the address https:\/\/ha\.example\.com.*old-tunnel/);
        assert.match(await failureText({ endpoints: [endpoint({ url: `${WEBHOOK_URL}/` })] }), /no endpoint with the address/);
        assert.match(await failureText({ endpoints: [endpoint({ url: "http://ha.example.com/api/v1/stripe/webhook" })] }), /no endpoint with the address/);
        assert.match(await failureText({ endpoints: [endpoint({ url: "https://ha.example.com/other" })] }), /no endpoint with the address/);
        assert.match(await failureText({ endpoints: [] }), /on that path: none/);
    });

    it("fails an expected address that is itself missing or wrong", async () => {
        assert.match(await failureText({ settings: { expectedWebhookUrl: undefined } }), /STRIPE_EXPECTED_WEBHOOK_URL is not set/);
        for (const [expectedWebhookUrl, reason] of [
            ["ha.example.com", /is not an address/],
            ["https://ha.example.com/stripe", /must end in exactly/],
            [`${WEBHOOK_URL}/`, /must end in exactly/],
            ["http://ha.example.com/api/v1/stripe/webhook", /must start with https/],
            ["https://localhost/api/v1/stripe/webhook", /public production host/],
        ] as const) {
            assert.match(await failureText({ settings: { expectedWebhookUrl } }), reason, expectedWebhookUrl);
        }
    });

    it("accepts the expected address in another spelling, and warns about a second endpoint elsewhere", async () => {
        const { findings } = await readiness({
            settings: { expectedWebhookUrl: "https://HA.example.com:443/api/v1/stripe/webhook" },
            endpoints: [endpoint(), endpoint({ url: "https://other.example.net/api/v1/stripe/webhook" })],
        });
        assert.deepEqual(failures(findings), []);
        assert.ok(findings.some((f) => f.level === "warn" && f.check.includes("other.example.net")));
    });

    it("fails a webhook endpoint in Test mode, disabled, too old or without the refund and dispute events", async () => {
        const of = (overrides: Record<string, unknown>) => failureText({ endpoints: [endpoint(overrides)] });
        assert.match(await of({ livemode: false }), /belongs to test mode/);
        assert.match(await of({ status: "disabled" }), /is disabled/);
        assert.match(await of({ api_version: "2024-06-20" }), /older than 2025-03-31/);
        const six = REQUIRED_WEBHOOK_EVENTS.filter((event) => !event.startsWith("charge."));
        assert.match(await of({ enabled_events: six }), /does not send: charge\.refunded, charge\.dispute\.created/);
        assert.equal(await of({ enabled_events: ["*"] }), "");
    });

    it("fails a missing billing portal configuration", async () => {
        assert.match(await failureText({ portal: [] }), /billing portal/);
        assert.match(await failureText({ portal: [{ is_default: false, active: true }] }), /billing portal/);
    });

    it("fails either Price when it is missing, charges the wrong amount, is not yearly or belongs to Test mode", async () => {
        for (const [which, id, amount, variable] of [
            ["regular", TEST_REGULAR_PRICE_ID, 4900, "regularPriceId"],
            ["temporary", TEST_TEMPORARY_PRICE_ID, 100, "temporaryPriceId"],
        ] as const) {
            const price = (value: number, overrides: Record<string, unknown> = {}) => ({ prices: [fakeStripePrice(id, value, { livemode: true, ...overrides })] });
            assert.match(await failureText({ pricing: { [variable]: "price_missing" } }), new RegExp(`${which} price price_missing: the Price does not exist`));
            assert.match(await failureText({ pricing: { [variable]: undefined } }), new RegExp(`${which} price \\(not set\\): STRIPE_PRICE_ID_ANNUAL`));
            assert.match(await failureText(price(amount + 1000)), new RegExp(`${which} price .*charges ${amount + 1000} cents`));
            assert.match(await failureText(price(amount, { livemode: false })), new RegExp(`${which} price .*test-mode Price`));
            assert.match(await failureText(price(amount, { active: false })), new RegExp(`${which} price .*archived`));
            assert.match(await failureText(price(amount, { currency: "eur" })), new RegExp(`${which} price .*EUR`));
            assert.match(await failureText(price(amount, { recurring: { interval: "month", interval_count: 1 } })), new RegExp(`${which} price .*once a year`));
        }
    });

    it("fails Price ids that are the same or swapped", async () => {
        assert.match(await failureText({ pricing: { temporaryPriceId: TEST_REGULAR_PRICE_ID } }), /price ids: .* are the same Price/);
        const swapped = await failureText({ pricing: { regularPriceId: TEST_TEMPORARY_PRICE_ID, temporaryPriceId: TEST_REGULAR_PRICE_ID } });
        assert.match(swapped, /regular price .*charges 100 cents/);
        assert.match(swapped, /temporary price .*charges 4900 cents/);
    });

    it("requires 49.00 and 1.00 even when the configuration and the Stripe Price agree on something else", async () => {
        const dearer = await failureText({ pricing: { regularAmount: "59" }, prices: [fakeStripePrice(TEST_REGULAR_PRICE_ID, 5900, { livemode: true })] });
        assert.match(dearer, /PRICING_ANNUAL_REGULAR_AMOUNT must be 49/);
        assert.match(dearer, /regular price .*charges 5900 cents/);
        assert.match(await failureText({ pricing: { temporaryAmount: "$1" } }), /PRICING_ANNUAL_TEMPORARY_AMOUNT must be 1\.00/);
        assert.equal(await failureText({ pricing: { regularAmount: "49.00", temporaryAmount: "1" } }), "");
    });

    it("fails a switched-on temporary price unless a promotion is meant to be running", async () => {
        assert.match(await failureText({ pricing: { temporaryEnabled: "true" } }), /temporary pricing: PRICING_TEMPORARY_ENABLED is on/);
        assert.match(await failureText({ pricing: { temporaryEnabled: "yes" } }), /must be "true" or "false"/);
        const allowed = await readiness({ pricing: { temporaryEnabled: "true" }, input: { allowPromotion: true } });
        assert.deepEqual(failures(allowed.findings), []);
        assert.ok(allowed.findings.some((f) => f.level === "warn" && f.check === "temporary pricing"));
    });

    it("only warns about an unconfirmed account and address when Test mode is being checked", async () => {
        const { findings } = await readiness({
            input: { expectedMode: "test" },
            settings: { mode: "test", secretKey: "sk_test_x", expectedAccountId: undefined, expectedWebhookUrl: undefined },
            endpoints: [endpoint({ livemode: false })],
            prices: [fakeStripePrice(TEST_REGULAR_PRICE_ID, 4900, { livemode: false }), fakeStripePrice(TEST_TEMPORARY_PRICE_ID, 100, { livemode: false })],
        });
        assert.deepEqual(failures(findings), []);
    });

    it("removes anything that looks like a key from Stripe's messages", () => {
        assert.equal(redact("Invalid API Key provided: sk_live_abc***123 and whsec_zzz"), "Invalid API Key provided: sk_[redacted] and whsec_[redacted]");
    });

    it("requires exactly the events the webhook handler acts on", () => {
        const route = fs.readFileSync(path.join(__dirname, "stripe.route.ts"), "utf8");
        const handled = [...route.matchAll(/case "((?:checkout|customer|invoice|charge)\.[a-z_.]+)"/g)].map((match) => match[1]!);
        assert.deepEqual([...new Set(handled)].sort(), [...REQUIRED_WEBHOOK_EVENTS].sort());
    });
});

describe("the migration report", () => {
    it("says what each stored customer and subscription will do, and writes nothing", async () => {
        const h = await createBillingHarness({ stripe: live() });
        try {
            await existingTestSubscriber(h);
            const fine = await h.createUser();
            await storedCustomer(h, fine, "cus_fine");
            const risky = await h.createUser();
            await storedCustomer(h, risky, "cus_live_lost");
            await storedSubscription(h, risky, { id: "sub_live_lost", customerId: "cus_live_lost", livemode: true });
            h.stripe.state.missingCustomers.add("cus_live_lost");
            const before = [await customerRows(h), await subscriptionRows(h)];

            const query = <T,>(sql: string) => h.database.rows<T>(sql);
            const report = await buildStripeMigrationReport({ query, stripe: h.stripe.stripe, settings: live() });
            const next = Object.fromEntries(report.customers.map((c) => [c.customerId, c.nextCheckout]));
            assert.deepEqual(next, {
                [`cus_old_${EXISTING_TEST_SUB}`]: "creates a new customer",
                cus_fine: "keeps the customer",
                cus_live_lost: "refused: has a live subscription (check the key)",
            });
            const access = Object.fromEntries(report.subscriptions.map((s) => [s.subscriptionId, s.access]));
            assert.equal(access[EXISTING_TEST_SUB], "grants nothing (Test mode on a live server)");
            assert.equal(access.sub_live_lost, "grants Pro");

            const granted = await buildStripeMigrationReport({ query, stripe: h.stripe.stripe, settings: live(EXISTING_TEST_SUB) });
            assert.equal(granted.subscriptions.find((s) => s.subscriptionId === EXISTING_TEST_SUB)!.access, "grants Pro (listed test grant)");
            assert.deepEqual(report.testGrants, []);
            assert.deepEqual(granted.testGrants.map((g) => [g.subscriptionId, g.keepsAccess]), [[EXISTING_TEST_SUB, true]]);
            assert.ok(granted.testGrants[0]!.periodEnd);

            const mistyped = await buildStripeMigrationReport({ query, stripe: h.stripe.stripe, settings: live("sub_mistyped") });
            assert.deepEqual(mistyped.testGrants.map((g) => [g.keepsAccess, g.detail]), [[false, "NOT FOUND in this database (check the id)"]]);
            const later = await buildStripeMigrationReport({ query, stripe: h.stripe.stripe, settings: live(EXISTING_TEST_SUB), now: new Date(Date.now() + 400 * DAY) });
            assert.equal(later.testGrants[0]!.keepsAccess, false);

            assert.deepEqual([await customerRows(h), await subscriptionRows(h)], before);
            assert.equal(h.stripe.state.customersCreated.length, 0);
        } finally {
            await h.close();
        }
    });
});

describe("checking a prepared Live file without touching the server's settings", () => {
    /** Runs a file through the real reader and returns what it left in the environment. */
    function readConfig(lines: string): Record<string, string | undefined> {
        const saved = { ...process.env };
        const file = path.join(os.tmpdir(), `stripe-config-${process.pid}.env`);
        fs.writeFileSync(file, lines);
        try {
            applyStripeConfigFile([`--config=${file}`]);
            return { ...process.env };
        } finally {
            fs.rmSync(file, { force: true });
            for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
            Object.assign(process.env, saved);
        }
    }

    it("never lets a comment become part of a value", () => {
        const read = readConfig(
            [
                "STRIPE_PRICE_ID_ANNUAL=price_a                # live, 49.00",
                'STRIPE_PRICE_ID_ANNUAL_TEMPORARY="price_b"    # live, 1.00',
                "STRIPE_TEST_ACCESS_SUBSCRIPTION_IDS=            # filled in later",
                "export STRIPE_MODE=live\t# tab before the comment",
                "STRIPE_SUCCESS_URL=https://ha.example.com/ok#paid  # a fragment stays",
                "PRICING_TEMPORARY_ENABLED=false # keep off",
            ].join("\r\n")
        );
        assert.equal(read.STRIPE_PRICE_ID_ANNUAL, "price_a");
        assert.equal(read.STRIPE_PRICE_ID_ANNUAL_TEMPORARY, "price_b");
        assert.equal(read.STRIPE_TEST_ACCESS_SUBSCRIPTION_IDS, "");
        assert.equal(read.STRIPE_MODE, "live");
        assert.equal(read.STRIPE_SUCCESS_URL, "https://ha.example.com/ok#paid");
        assert.equal(read.PRICING_TEMPORARY_ENABLED, "false");
    });

    it("the template in STRIPE_LIVE_MIGRATION.md keeps the existing subscriber, leaves the promotion off and passes once filled in", async () => {
        const runbook = fs.readFileSync(path.join(__dirname, "../../../STRIPE_LIVE_MIGRATION.md"), "utf8").replace(/\r\n/g, "\n");
        const blocks = [...runbook.matchAll(/```[a-z]*\n([\s\S]*?)```/g)].map((match) => match[1]!);
        const templates = blocks.filter((block) => /^STRIPE_SECRET_KEY=/m.test(block));
        assert.equal(templates.length, 1);
        const template = templates[0]!;
        assert.doesNotMatch(template, /#/, "no comments in the template: it is copied into .env");
        assert.match(template, /^STRIPE_TEST_ACCESS_SUBSCRIPTION_IDS=sub_1Ty7XVK5rUsU41YTW7nnUsxj$/m);
        assert.match(template, /^PRICING_TEMPORARY_ENABLED=false$/m);
        assert.match(template, /^STRIPE_MODE=live$/m);

        const filled = template
            .replace(/^STRIPE_SECRET_KEY=.*$/m, "STRIPE_SECRET_KEY=sk_live_filled")
            .replace(/^STRIPE_WEBHOOK_SECRET=.*$/m, "STRIPE_WEBHOOK_SECRET=whsec_filled")
            .replace(/^STRIPE_EXPECTED_ACCOUNT_ID=.*$/m, "STRIPE_EXPECTED_ACCOUNT_ID=acct_live")
            .replace(/^STRIPE_PRICE_ID_ANNUAL=.*$/m, `STRIPE_PRICE_ID_ANNUAL=${TEST_REGULAR_PRICE_ID}`)
            .replace(/^STRIPE_PRICE_ID_ANNUAL_TEMPORARY=.*$/m, `STRIPE_PRICE_ID_ANNUAL_TEMPORARY=${TEST_TEMPORARY_PRICE_ID}`)
            .replace(/^(STRIPE_(?:SUCCESS|CANCEL|BILLING_PORTAL_RETURN)_URL)=.*$/gm, "$1=https://ha.example.com/x");
        const read = readConfig(filled);
        const settings = readinessSettings({ ...read, NODE_ENV: "production" } as unknown as Parameters<typeof readinessSettings>[0]);
        const { stripe } = fakeLiveAccount({ endpoints: [endpoint({ url: settings.expectedWebhookUrl })] });
        const findings = await checkStripeReadiness({ stripe, expectedMode: "live", settings, sdkApiVersion: Stripe.API_VERSION });
        assert.deepEqual(failures(findings), []);
    });

    it("uses only the file's STRIPE_ and PRICING_ values, inheriting none from the running configuration", () => {
        const saved = { ...process.env };
        const file = path.join(os.tmpdir(), `stripe-live-${process.pid}.env`);
        fs.writeFileSync(file, ['# live', 'STRIPE_MODE=live', 'STRIPE_SECRET_KEY="sk_live_from_file"', "PRICING_TEMPORARY_ENABLED=false", "DATABASE_URL=postgres://elsewhere", ""].join("\n"));
        try {
            process.env.STRIPE_PRICE_ID_ANNUAL = "price_from_running_server";
            const databaseUrl = process.env.DATABASE_URL;
            assert.equal(applyStripeConfigFile([`--config=${file}`]), file);
            assert.equal(process.env.STRIPE_MODE, "live");
            assert.equal(process.env.STRIPE_SECRET_KEY, "sk_live_from_file");
            assert.equal(process.env.STRIPE_PRICE_ID_ANNUAL, undefined);
            assert.equal(process.env.DATABASE_URL, databaseUrl, "only Stripe and pricing settings are taken from the file");
            assert.equal(applyStripeConfigFile([]), null);
        } finally {
            fs.rmSync(file, { force: true });
            for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
            Object.assign(process.env, saved);
        }
    });
});
