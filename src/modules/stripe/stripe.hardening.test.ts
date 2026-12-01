import "./stripe.test-env";
import "../shopify/shopify.test-env";

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import {
    createBillingHarness,
    DAY,
    signedStripeEvent,
    stripeSubscription,
    type BillingHarness,
} from "../revenuecat/revenuecat.test-env";

let h: BillingHarness;

before(async () => {
    h = await createBillingHarness();
});
after(async () => {
    await h.close();
});
beforeEach(async () => {
    await h.reset();
});

const post = (url: string, user: { id: string; email: string } | null, body: Record<string, unknown> = {}) =>
    h.app.inject({
        method: "POST",
        url,
        headers: { ...(user ? h.authHeaders(user) : {}), "content-type": "application/json" },
        payload: JSON.stringify(body),
    });

const checkout = (user: { id: string; email: string } | null, body: Record<string, unknown> = {}) =>
    post("/api/v1/stripe/checkout", user, { successUrl: "https://app.example/ok", cancelUrl: "https://app.example/no", ...body });

const sendEvent = (event: { id?: string; type: string; object: unknown; created?: number }, signatureOverride?: string) => {
    const { payload, signature } = signedStripeEvent(h.stripe.stripe, event);
    return h.app.inject({
        method: "POST",
        url: "/api/v1/stripe/webhook",
        headers: { "content-type": "application/json", "stripe-signature": signatureOverride ?? signature },
        payload,
    });
};

/** A signed-in account that has been through checkout (so a Stripe customer is bound to it). */
const customerFor = async (user: { id: string; email: string }): Promise<string> => {
    const response = await checkout(user);
    assert.equal(response.statusCode, 200);
    const [row] = await h.database.rows<{ stripe_customer_id: string }>(
        `SELECT stripe_customer_id FROM stripe_customers WHERE user_id = '${user.id}'`
    );
    return row!.stripe_customer_id;
};

const subscriptionRows = () => h.database.rows<Record<string, any>>(`SELECT * FROM stripe_subscriptions ORDER BY created_at`);

describe("Stripe checkout needs a signed-in account", () => {
    it("rejects a guest and creates nothing at Stripe", async () => {
        const response = await checkout(null);
        assert.equal(response.statusCode, 401);
        assert.equal(h.stripe.state.customersCreated.length, 0);
        assert.equal(h.stripe.state.sessionsCreated.length, 0);
    });

    it("rejects the billing portal for a guest", async () => {
        const response = await post("/api/v1/stripe/portal", null, { returnUrl: "https://app.example/back" });
        assert.equal(response.statusCode, 401);
    });

    it("binds the Stripe customer and the checkout session to the signed-in account, from the token only", async () => {
        const user = await h.createUser();
        const other = await h.createUser();
        const response = await checkout(user, { userId: other.id, metadata: { userId: other.id } });
        assert.equal(response.statusCode, 200);
        assert.equal(response.json().url, "https://checkout.stripe.com/c/pay/cs_test_fake");

        const session = h.stripe.state.sessionsCreated[0] as Record<string, any>;
        assert.equal(session.client_reference_id, user.id);
        assert.equal(session.metadata.userId, user.id);
        assert.equal(session.subscription_data.metadata.userId, user.id);
        assert.equal(session.mode, "subscription");

        const bound = await h.database.rows(`SELECT user_id FROM stripe_customers`);
        assert.deepEqual(bound, [{ user_id: user.id }]);
    });

    it("reuses the same customer for the same account", async () => {
        const user = await h.createUser();
        const first = await customerFor(user);
        const second = await customerFor(user);
        assert.equal(first, second);
        assert.equal(h.stripe.state.customersCreated.length, 1);
    });

    it("does not let a client pick a different price than the one configured on the server", async () => {
        const user = await h.createUser();
        const rejected = await checkout(user, { priceId: "price_someone_elses_cheap_plan" });
        assert.equal(rejected.statusCode, 400);
        assert.equal(h.stripe.state.sessionsCreated.length, 0);

        const accepted = await checkout(user, { priceId: "price_test_annual" });
        assert.equal(accepted.statusCode, 200);
        assert.equal(((h.stripe.state.sessionsCreated[0] as Record<string, any>).line_items as Array<{ price: string }>)[0]!.price, "price_test_annual");

        const defaulted = await checkout(user);
        assert.equal(defaulted.statusCode, 200, "with no price in the request the configured one is used");
    });

    it("refuses a second checkout for someone who already has an individual subscription", async () => {
        const user = await h.createUser();
        await h.database.exec(
            `INSERT INTO store_entitlements (platform, store, original_transaction_id, expires_at, is_active, owner_user_id, status, last_verified_at)
             VALUES ('ios', 'app_store', 'ALREADY', now() + interval '10 days', true, '${user.id}', 'active', now())`
        );
        const response = await checkout(user);
        assert.equal(response.statusCode, 409);
        assert.equal(h.stripe.state.sessionsCreated.length, 0, "no second charge is even offered");
    });
});

describe("Stripe webhook verification", () => {
    it("rejects an invalid signature and records nothing", async () => {
        const user = await h.createUser();
        const customerId = await customerFor(user);
        h.stripe.state.subscriptions.set("sub_1", stripeSubscription({ id: "sub_1", customerId, metadataUserId: user.id }));

        const response = await sendEvent({ type: "customer.subscription.updated", object: { id: "sub_1" } }, "t=1,v1=deadbeef");
        assert.equal(response.statusCode, 400);
        assert.equal((await h.billingEvents("stripe")).length, 0);
        assert.deepEqual(await subscriptionRows(), []);
        assert.equal((await h.me(user)).hasAccess, false);
    });

    it("rejects a request with no signature header or a signature made with another secret", async () => {
        const noHeader = await h.app.inject({
            method: "POST",
            url: "/api/v1/stripe/webhook",
            headers: { "content-type": "application/json" },
            payload: JSON.stringify({ id: "evt_1", type: "customer.subscription.updated" }),
        });
        assert.equal(noHeader.statusCode, 400);

        const payload = JSON.stringify({ id: "evt_2", object: "event", type: "customer.subscription.updated", data: { object: { id: "sub_1" } } });
        const wrongSecret = h.stripe.stripe.webhooks.generateTestHeaderString({ payload, secret: "whsec_someone_else" });
        const forged = await h.app.inject({
            method: "POST",
            url: "/api/v1/stripe/webhook",
            headers: { "content-type": "application/json", "stripe-signature": wrongSecret },
            payload,
        });
        assert.equal(forged.statusCode, 400);
        assert.equal((await h.billingEvents("stripe")).length, 0);
    });

    it("fails closed when no webhook secret is configured", async () => {
        const unconfigured = await createBillingHarness({ stripeWebhookSecret: undefined });
        try {
            const { payload, signature } = signedStripeEvent(unconfigured.stripe.stripe, { type: "customer.subscription.updated", object: { id: "sub_1" } });
            const response = await unconfigured.app.inject({
                method: "POST",
                url: "/api/v1/stripe/webhook",
                headers: { "content-type": "application/json", "stripe-signature": signature },
                payload,
            });
            assert.equal(response.statusCode, 400);
            assert.deepEqual(await unconfigured.billingEvents("stripe"), []);
        } finally {
            await unconfigured.close();
        }
    });
});

describe("Stripe grants access only for a verified, paid subscription", () => {
    it("grants Pro from the subscription's own status as read from Stripe, for the account bound at checkout", async () => {
        const user = await h.createUser();
        const customerId = await customerFor(user);
        h.stripe.state.subscriptions.set("sub_1", stripeSubscription({ id: "sub_1", customerId, metadataUserId: user.id }));

        const response = await sendEvent({ type: "customer.subscription.created", object: { id: "sub_1" } });
        assert.equal(response.statusCode, 200);
        const me = await h.me(user);
        assert.equal(me.hasAccess, true);
        assert.equal(me.source, "individual_stripe");
        assert.equal(me.autoRenewing, true);
    });

    it("a completed checkout alone is not enough: an unpaid (incomplete) subscription grants nothing", async () => {
        const user = await h.createUser();
        const customerId = await customerFor(user);
        h.stripe.state.subscriptions.set("sub_unpaid", stripeSubscription({ id: "sub_unpaid", customerId, metadataUserId: user.id, status: "incomplete" }));

        const response = await sendEvent({
            type: "checkout.session.completed",
            object: { id: "cs_1", mode: "subscription", subscription: "sub_unpaid", payment_status: "unpaid", client_reference_id: user.id, customer: customerId, metadata: { userId: user.id } },
        });
        assert.equal(response.statusCode, 200);
        assert.equal((await h.me(user)).hasAccess, false);
    });

    it("grants access once the checkout's subscription is active", async () => {
        const user = await h.createUser();
        const customerId = await customerFor(user);
        h.stripe.state.subscriptions.set("sub_paid", stripeSubscription({ id: "sub_paid", customerId, metadataUserId: user.id }));
        await sendEvent({
            type: "checkout.session.completed",
            object: { id: "cs_2", mode: "subscription", subscription: "sub_paid", payment_status: "paid", client_reference_id: user.id, customer: customerId },
        });
        assert.equal((await h.me(user)).hasAccess, true);
    });

    it("a trial grants access", async () => {
        const user = await h.createUser();
        const customerId = await customerFor(user);
        h.stripe.state.subscriptions.set("sub_trial", stripeSubscription({ id: "sub_trial", customerId, metadataUserId: user.id, status: "trialing" }));
        await sendEvent({ type: "customer.subscription.created", object: { id: "sub_trial" } });
        assert.equal((await h.me(user)).hasAccess, true);
    });

    it("a failed payment (past_due) does not grant access", async () => {
        const user = await h.createUser();
        const customerId = await customerFor(user);
        h.stripe.state.subscriptions.set("sub_due", stripeSubscription({ id: "sub_due", customerId, metadataUserId: user.id, status: "past_due" }));
        await sendEvent({ type: "invoice.payment_failed", object: { id: "in_1", parent: { subscription_details: { subscription: "sub_due" } } } });
        assert.equal((await h.me(user)).hasAccess, false);
        assert.equal((await subscriptionRows())[0]!.status, "past_due");
    });
});

describe("renewal, cancellation, expiry", () => {
    it("cancel-at-period-end keeps access until the period ends and is not auto-renewing", async () => {
        const user = await h.createUser();
        const customerId = await customerFor(user);
        h.stripe.state.subscriptions.set("sub_c", stripeSubscription({ id: "sub_c", customerId, metadataUserId: user.id, cancelAtPeriodEnd: true }));
        await sendEvent({ type: "customer.subscription.updated", object: { id: "sub_c" } });
        const me = await h.me(user);
        assert.equal(me.hasAccess, true);
        assert.equal(me.autoRenewing, false);
    });

    it("a deleted (cancelled) subscription ends access", async () => {
        const user = await h.createUser();
        const customerId = await customerFor(user);
        h.stripe.state.subscriptions.set("sub_d", stripeSubscription({ id: "sub_d", customerId, metadataUserId: user.id }));
        await sendEvent({ type: "customer.subscription.created", object: { id: "sub_d" } });
        assert.equal((await h.me(user)).hasAccess, true);

        const canceled = stripeSubscription({ id: "sub_d", customerId, metadataUserId: user.id, status: "canceled" });
        await sendEvent({ type: "customer.subscription.deleted", object: canceled, created: Math.floor(Date.now() / 1000) + 5 });
        assert.equal((await h.me(user)).hasAccess, false);
    });

    it("an elapsed period ends access even if no event ever said so", async () => {
        const user = await h.createUser();
        const customerId = await customerFor(user);
        h.stripe.state.subscriptions.set("sub_e", stripeSubscription({ id: "sub_e", customerId, metadataUserId: user.id, periodEndMs: Date.now() - DAY }));
        await sendEvent({ type: "customer.subscription.updated", object: { id: "sub_e" } });
        assert.equal((await h.me(user)).hasAccess, false);
    });

    it("renewal extends the period", async () => {
        const user = await h.createUser();
        const customerId = await customerFor(user);
        h.stripe.state.subscriptions.set("sub_r", stripeSubscription({ id: "sub_r", customerId, metadataUserId: user.id, periodEndMs: Date.now() + 5 * DAY, latestInvoiceId: "in_a" }));
        await sendEvent({ type: "invoice.paid", object: { id: "in_a", parent: { subscription_details: { subscription: "sub_r" } } } });
        const farther = Date.now() + 370 * DAY;
        h.stripe.state.subscriptions.set("sub_r", stripeSubscription({ id: "sub_r", customerId, metadataUserId: user.id, periodEndMs: farther, latestInvoiceId: "in_b" }));
        await sendEvent({ type: "invoice.paid", object: { id: "in_b", parent: { subscription_details: { subscription: "sub_r" } } } });
        const [row] = await subscriptionRows();
        assert.equal(new Date(row!.current_period_end).getTime(), Math.floor(farther / 1000) * 1000);
    });
});

describe("refunds and disputes", () => {
    const setUp = async (subscriptionId: string) => {
        const user = await h.createUser();
        const customerId = await customerFor(user);
        h.stripe.state.subscriptions.set(subscriptionId, stripeSubscription({ id: subscriptionId, customerId, metadataUserId: user.id, latestInvoiceId: "in_pay" }));
        await sendEvent({ type: "customer.subscription.created", object: { id: subscriptionId } });
        assert.equal((await h.me(user)).hasAccess, true);
        h.stripe.state.invoiceForPaymentIntent.set("pi_1", "in_pay");
        h.stripe.state.subscriptionForInvoice.set("in_pay", subscriptionId);
        return { user, customerId };
    };

    it("a full refund of the current payment ends access", async () => {
        const { user } = await setUp("sub_ref");
        await sendEvent({ type: "charge.refunded", object: { id: "ch_1", refunded: true, payment_intent: "pi_1" } });
        assert.equal((await h.me(user)).hasAccess, false);
        assert.equal((await subscriptionRows())[0]!.provider_status, "refunded");
    });

    it("a partial refund does not", async () => {
        const { user } = await setUp("sub_part");
        const response = await sendEvent({ type: "charge.refunded", object: { id: "ch_2", refunded: false, payment_intent: "pi_1" } });
        assert.equal(response.statusCode, 200);
        assert.equal((await h.me(user)).hasAccess, true);
    });

    it("a dispute ends access too", async () => {
        const { user } = await setUp("sub_disp");
        h.stripe.state.charges.set("ch_d", { id: "ch_d", payment_intent: "pi_1", refunded: false } as never);
        await sendEvent({ type: "charge.dispute.created", object: { id: "dp_1", charge: "ch_d" } });
        assert.equal((await h.me(user)).hasAccess, false);
        assert.equal((await subscriptionRows())[0]!.provider_status, "disputed");
    });

    it("a refund stays in force across re-reads of the same invoice, and ends when a newer paid invoice arrives", async () => {
        const { user, customerId } = await setUp("sub_again");
        await sendEvent({ type: "charge.refunded", object: { id: "ch_3", refunded: true, payment_intent: "pi_1" } });
        assert.equal((await h.me(user)).hasAccess, false);

        // Stripe tells us the subscription changed, but it is still the refunded invoice.
        await sendEvent({ type: "customer.subscription.updated", object: { id: "sub_again" } });
        assert.equal((await h.me(user)).hasAccess, false);

        // The customer pays again: a NEW latest invoice.
        h.stripe.state.subscriptions.set("sub_again", stripeSubscription({ id: "sub_again", customerId, metadataUserId: user.id, latestInvoiceId: "in_new" }));
        await sendEvent({ type: "customer.subscription.updated", object: { id: "sub_again" } });
        assert.equal((await h.me(user)).hasAccess, true);
    });
});

describe("a customer or subscription is never reassigned", () => {
    it("ignores metadata that names a different account than the one the customer was bound to", async () => {
        const owner = await h.createUser();
        const attacker = await h.createUser();
        const customerId = await customerFor(owner);
        h.stripe.state.subscriptions.set("sub_x", stripeSubscription({ id: "sub_x", customerId, metadataUserId: attacker.id }));

        const response = await sendEvent({ type: "customer.subscription.created", object: { id: "sub_x" } });
        assert.equal(response.statusCode, 200, "acknowledged: retrying cannot make it succeed");
        assert.deepEqual(await subscriptionRows(), []);
        assert.equal((await h.me(attacker)).hasAccess, false);
        assert.equal((await h.me(owner)).hasAccess, false);
        const bound = await h.database.rows(`SELECT user_id FROM stripe_customers`);
        assert.deepEqual(bound, [{ user_id: owner.id }]);
        assert.equal((await h.billingEvents("stripe"))[0]!.status, "conflict");
    });

    it("never moves an existing subscription to another account", async () => {
        const owner = await h.createUser();
        const other = await h.createUser();
        const ownerCustomer = await customerFor(owner);
        const otherCustomer = await customerFor(other);
        h.stripe.state.subscriptions.set("sub_own", stripeSubscription({ id: "sub_own", customerId: ownerCustomer, metadataUserId: owner.id }));
        await sendEvent({ type: "customer.subscription.created", object: { id: "sub_own" } });

        // The same subscription id now shows up under the other account's customer.
        h.stripe.state.subscriptions.set("sub_own", stripeSubscription({ id: "sub_own", customerId: otherCustomer, metadataUserId: other.id }));
        const response = await sendEvent({ type: "customer.subscription.updated", object: { id: "sub_own" } });
        assert.equal(response.statusCode, 200);

        const [row] = await subscriptionRows();
        assert.equal(row!.user_id, owner.id);
        assert.equal(row!.stripe_customer_id, ownerCustomer);
        assert.equal((await h.me(other)).hasAccess, false);

        // The attempt is on record as a conflict, and the stored state was not refreshed from the foreign read.
        const events = await h.billingEvents("stripe");
        const last = events[events.length - 1]!;
        assert.equal(last.status, "conflict");
        assert.equal(last.detail, "subscription_belongs_to_a_different_account");
    });

    it("an account keeps the one customer it was given even if Stripe reports metadata for another customer", async () => {
        const user = await h.createUser();
        const boundCustomer = await customerFor(user);
        h.stripe.state.subscriptions.set("sub_y", stripeSubscription({ id: "sub_y", customerId: "cus_someone_else", metadataUserId: user.id }));

        await sendEvent({ type: "customer.subscription.created", object: { id: "sub_y" } });
        const bound = await h.database.rows<{ stripe_customer_id: string }>(`SELECT stripe_customer_id FROM stripe_customers`);
        assert.deepEqual(bound, [{ stripe_customer_id: boundCustomer }]);
        assert.deepEqual(await subscriptionRows(), []);
    });
});

describe("duplicate, stale and failed deliveries", () => {
    it("a duplicate event is acknowledged and applied once", async () => {
        const user = await h.createUser();
        const customerId = await customerFor(user);
        h.stripe.state.subscriptions.set("sub_dup", stripeSubscription({ id: "sub_dup", customerId, metadataUserId: user.id }));
        const event = { id: "evt_dup_1", type: "customer.subscription.created", object: { id: "sub_dup" } };

        assert.equal((await sendEvent(event)).statusCode, 200);
        assert.equal((await sendEvent(event)).statusCode, 200);
        assert.equal((await subscriptionRows()).length, 1);
        assert.equal((await h.billingEvents("stripe")).length, 1);
        assert.equal(h.stripe.state.retrieveCalls.length, 2, "Stripe is read for each delivery, the database is written once");
    });

    it("an older read cannot overwrite a newer one", async () => {
        const user = await h.createUser();
        const customerId = await customerFor(user);
        h.stripe.state.subscriptions.set("sub_ord", stripeSubscription({ id: "sub_ord", customerId, metadataUserId: user.id }));
        await sendEvent({ type: "customer.subscription.updated", object: { id: "sub_ord" } });
        assert.equal((await h.me(user)).hasAccess, true);

        // A cancellation that Stripe generated an hour AGO is delivered only now.
        const canceled = stripeSubscription({ id: "sub_ord", customerId, metadataUserId: user.id, status: "canceled" });
        const response = await sendEvent({ type: "customer.subscription.deleted", object: canceled, created: Math.floor(Date.now() / 1000) - 3600 });
        assert.equal(response.statusCode, 200);
        assert.equal((await h.me(user)).hasAccess, true, "the newer state stands");
        const events = await h.billingEvents("stripe");
        assert.equal(events[events.length - 1]!.status, "stale");
    });

    it("answers 5xx and records nothing when Stripe cannot be read, so Stripe retries", async () => {
        const user = await h.createUser();
        const customerId = await customerFor(user);
        h.stripe.state.subscriptions.set("sub_down", stripeSubscription({ id: "sub_down", customerId, metadataUserId: user.id }));
        h.stripe.state.down = true;
        const event = { id: "evt_down_1", type: "customer.subscription.created", object: { id: "sub_down" } };

        const failed = await sendEvent(event);
        assert.equal(failed.statusCode, 500);
        assert.equal((await h.billingEvents("stripe")).length, 0, "not marked as handled");

        h.stripe.state.down = false;
        assert.equal((await sendEvent(event)).statusCode, 200);
        assert.equal((await h.me(user)).hasAccess, true);
    });

    it("an unrelated event type is acknowledged and changes nothing", async () => {
        const response = await sendEvent({ type: "customer.created", object: { id: "cus_1" } });
        assert.equal(response.statusCode, 200);
        assert.deepEqual(await subscriptionRows(), []);
    });

    it("one account with a live subscription is not hidden by a newer cancelled one", async () => {
        const user = await h.createUser();
        const customerId = await customerFor(user);
        h.stripe.state.subscriptions.set("sub_live", stripeSubscription({ id: "sub_live", customerId, metadataUserId: user.id }));
        await sendEvent({ type: "customer.subscription.created", object: { id: "sub_live" } });
        h.stripe.state.subscriptions.set("sub_old", stripeSubscription({ id: "sub_old", customerId, metadataUserId: user.id, status: "canceled" }));
        await sendEvent({ type: "customer.subscription.updated", object: { id: "sub_old" } });
        assert.equal((await h.me(user)).hasAccess, true);
    });
});
