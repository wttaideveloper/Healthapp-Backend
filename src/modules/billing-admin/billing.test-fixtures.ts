/**
 * Shared fixtures for the billing admin tests. Test-only. Data is created the way it is created in production: through the
 * RevenueCat webhook and the Stripe webhook, so the transaction rows the admin API reads are the ones the real handlers write.
 */
import "../stripe/stripe.test-env";
import "../shopify/shopify.test-env";

import assert from "node:assert/strict";

import {
    DAY,
    rcWebhookBody,
    signedStripeEvent,
    stripeSubscription,
    type BillingHarness,
    type RcEventInput,
} from "../revenuecat/revenuecat.test-env";

export const HOUR = 60 * 60 * 1000;

export type TestUser = { id: string; email: string; role?: string };

export async function makeAdmin(h: BillingHarness): Promise<TestUser> {
    return h.createUser({ role: "admin", name: "Admin Person", email: `admin-${Math.random().toString(36).slice(2, 8)}@example.com` });
}

/** A RevenueCat purchase event with money on it, delivered through the real webhook. */
export async function rcPurchase(
    h: BillingHarness,
    options: {
        user: TestUser | string;
        transactionId: string;
        originalTransactionId?: string;
        type?: "INITIAL_PURCHASE" | "RENEWAL";
        store?: string;
        productId?: string;
        price?: number | null;
        currency?: string | null;
        priceUsd?: number | null;
        takehome?: number | null;
        eventAt?: number;
        expiresInMs?: number;
        periodType?: string;
        environment?: string;
        extra?: Record<string, unknown>;
    }
) {
    const eventAt = options.eventAt ?? Date.now() - HOUR;
    const money: Record<string, unknown> = {};
    if (options.price !== undefined && options.price !== null) money.price_in_purchased_currency = options.price;
    if (options.priceUsd !== undefined && options.priceUsd !== null) money.price = options.priceUsd;
    else if (options.price !== undefined && options.price !== null && (options.currency ?? "USD") === "USD") money.price = options.price;
    if (options.currency !== undefined && options.currency !== null) money.currency = options.currency;
    if (options.takehome !== undefined && options.takehome !== null) money.takehome_percentage = options.takehome;

    const input: RcEventInput = {
        type: options.type ?? "INITIAL_PURCHASE",
        appUserId: typeof options.user === "string" ? options.user : options.user.id,
        transactionId: options.transactionId,
        originalTransactionId: options.originalTransactionId ?? options.transactionId,
        store: options.store ?? "APP_STORE",
        productId: options.productId ?? "healthage_pro_annual",
        eventTimestampMs: eventAt,
        expirationMs: eventAt + (options.expiresInMs ?? 365 * DAY),
        periodType: options.periodType,
        environment: options.environment,
        extra: { ...money, ...(options.extra ?? {}) },
    };
    const response = await h.webhook(rcWebhookBody(input));
    assert.equal(response.statusCode, 200, response.body);
    return response.json() as { ok: true; result: string };
}

export async function rcEvent(h: BillingHarness, input: RcEventInput) {
    const response = await h.webhook(rcWebhookBody(input));
    assert.equal(response.statusCode, 200, response.body);
    return response.json() as { ok: true; result: string };
}

/* ------------------------------------------------------------------------------------------------------------- */
/* Stripe                                                                                                         */
/* ------------------------------------------------------------------------------------------------------------- */

export async function stripeCustomerFor(h: BillingHarness, user: TestUser): Promise<string> {
    const response = await h.request("POST", "/api/v1/stripe/checkout", user, {
        successUrl: "https://app.example/ok",
        cancelUrl: "https://app.example/no",
    });
    assert.equal(response.statusCode, 200, response.body);
    const [row] = await h.database.rows<{ stripe_customer_id: string }>(`SELECT stripe_customer_id FROM stripe_customers WHERE user_id = '${user.id}'`);
    return row!.stripe_customer_id;
}

export function sendStripe(h: BillingHarness, event: { id?: string; type: string; object: unknown; created?: number }) {
    const { payload, signature } = signedStripeEvent(h.stripe.stripe, event);
    return h.app.inject({
        method: "POST",
        url: "/api/v1/stripe/webhook",
        headers: { "content-type": "application/json", "stripe-signature": signature },
        payload,
    });
}

export function stripeInvoice(options: {
    id: string;
    subscriptionId: string;
    customerId: string;
    amountPaid: number;
    currency?: string;
    reason?: string;
    livemode?: boolean;
    paidAt?: number;
}) {
    const now = options.paidAt ?? Math.floor(Date.now() / 1000);
    return {
        id: options.id,
        object: "invoice",
        amount_paid: options.amountPaid,
        currency: options.currency ?? "usd",
        billing_reason: options.reason ?? "subscription_create",
        created: now,
        status_transitions: { paid_at: now },
        customer: options.customerId,
        livemode: options.livemode ?? true,
        parent: { subscription_details: { subscription: options.subscriptionId } },
        lines: { data: [{ pricing: { price_details: { price: "price_test_annual" } }, period: { end: now + 365 * 86400 } }] },
    };
}

/** Creates a Stripe subscription for the user and pays its first invoice, through the real webhook. */
export async function stripeSubscribe(
    h: BillingHarness,
    user: TestUser,
    options: { subscriptionId: string; invoiceId: string; amountPaid?: number; currency?: string; status?: "active" | "trialing" | "past_due" | "canceled"; cancelAtPeriodEnd?: boolean; periodEndMs?: number }
) {
    const customerId = await stripeCustomerFor(h, user);
    h.stripe.state.subscriptions.set(
        options.subscriptionId,
        stripeSubscription({
            id: options.subscriptionId,
            customerId,
            metadataUserId: user.id,
            status: options.status ?? "active",
            cancelAtPeriodEnd: options.cancelAtPeriodEnd,
            periodEndMs: options.periodEndMs,
            latestInvoiceId: options.invoiceId,
        })
    );
    const created = await sendStripe(h, { type: "customer.subscription.created", object: { id: options.subscriptionId } });
    assert.equal(created.statusCode, 200, created.body);
    const paid = await sendStripe(h, {
        type: "invoice.paid",
        object: stripeInvoice({
            id: options.invoiceId,
            subscriptionId: options.subscriptionId,
            customerId,
            amountPaid: options.amountPaid ?? 4900,
            currency: options.currency,
        }),
    });
    assert.equal(paid.statusCode, 200, paid.body);
    return { customerId };
}

export const json = (response: { json: () => any }) => response.json();
