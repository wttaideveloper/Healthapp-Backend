/**
 * Test support for the subscription verification tests. Test-only (the `.test-env.ts` suffix keeps it out of the build).
 *
 * A real in-memory Postgres (PGlite) with the project's own migrations, the REAL JWT authentication plugin, the real
 * entitlement / RevenueCat webhook / Stripe routes, and a controllable fake RevenueCat. Nothing here touches a real
 * database or a real payment provider, and no network call is made.
 */
import "../shopify/shopify.test-env";

import { randomUUID } from "node:crypto";

import Fastify, { type FastifyInstance, type LightMyRequestResponse } from "fastify";
import fastifyRawBody from "fastify-raw-body";
import { serializerCompiler, validatorCompiler } from "fastify-type-provider-zod";
import Stripe from "stripe";

import { authPlugin } from "@plugins/auth.plugin";
import { errorHandlerPlugin } from "@plugins/error-handler.plugin";
import { createTestDatabase, type TestDatabase } from "../shopify/shopify.pglite.test-env";
import { entitlementRoutes } from "../entitlement/entitlement.route";
import { reportSyncRoutes } from "../report-sync/report-sync.route";
import { stripeRoutes } from "../stripe/stripe.route";
import { pricingRoutes } from "../pricing/pricing.route";
import type { SubscriptionPricing } from "../pricing/pricing.config";
import type { StripeSettings } from "../stripe/stripe.mode";
import { billingAdminRoutes } from "../billing-admin/billing.route";
import {
    normalizeSubscriber,
    RevenueCatUnavailableError,
    subscriberResponseSchema,
    type RevenueCatVerifier,
    type VerifiedSubscriber,
} from "./revenuecat.api";
import { revenueCatWebhookRoutes } from "./revenuecat.webhook.route";

export const WEBHOOK_AUTH = "test-revenuecat-webhook-authorization-value";
export const RC_SECRET_KEY = "sk_test_revenuecat_secret_key_should_never_be_logged";
export const STRIPE_WEBHOOK_SECRET = "whsec_test_stripe_webhook_secret";
export const PRO_PRODUCT = "healthage_pro_annual";

export const DAY = 24 * 60 * 60 * 1000;

/* ------------------------------------------------------------------------------------------------------------- */
/* RevenueCat fakes                                                                                               */
/* ------------------------------------------------------------------------------------------------------------- */

export type RcSubscriberInput = {
    productId?: string;
    store?: string;
    storeTransactionId?: string | number | null;
    expiresInMs?: number;
    periodType?: string;
    unsubscribed?: boolean;
    billingIssue?: boolean;
    graceInMs?: number | null;
    refunded?: boolean;
    sandbox?: boolean;
    originalAppUserId?: string;
    requestDateMs?: number;
    /** Leave the "pro" entitlement out entirely (nothing bought, or RevenueCat has not caught up). */
    noEntitlement?: boolean;
};

/** A RevenueCat v1 "Get or Create Subscriber" response, built the way RevenueCat documents it. */
export function rcSubscriberResponse(input: RcSubscriberInput = {}): Record<string, unknown> {
    const requestDateMs = input.requestDateMs ?? Date.now();
    const iso = (ms: number) => new Date(ms).toISOString();
    const productId = input.productId ?? PRO_PRODUCT;
    const expires = requestDateMs + (input.expiresInMs ?? 30 * DAY);

    const subscriber: Record<string, unknown> = {
        original_app_user_id: input.originalAppUserId ?? "ignored",
        entitlements: {},
        subscriptions: {},
    };

    if (!input.noEntitlement) {
        subscriber.entitlements = {
            pro: { expires_date: iso(expires), product_identifier: productId, purchase_date: iso(requestDateMs - DAY) },
        };
        subscriber.subscriptions = {
            [productId]: {
                store: input.store ?? "app_store",
                store_transaction_id: input.storeTransactionId === undefined ? "1000000111" : input.storeTransactionId,
                expires_date: iso(expires),
                purchase_date: iso(requestDateMs - DAY),
                original_purchase_date: iso(requestDateMs - DAY),
                period_type: input.periodType ?? "normal",
                is_sandbox: input.sandbox ?? false,
                unsubscribe_detected_at: input.unsubscribed ? iso(requestDateMs - 1000) : null,
                billing_issues_detected_at: input.billingIssue ? iso(requestDateMs - 1000) : null,
                grace_period_expires_date: input.graceInMs ? iso(requestDateMs + input.graceInMs) : null,
                refunded_at: input.refunded ? iso(requestDateMs - 500) : null,
            },
        };
    }
    return { request_date_ms: requestDateMs, request_date: iso(requestDateMs), subscriber };
}

export type FakeRevenueCat = {
    verifier: RevenueCatVerifier;
    /** Switch the verifier between configured (default) and not configured. */
    setConfigured(value: boolean): void;
    /** App User IDs RevenueCat was asked about, in order. */
    calls: string[];
    /** What RevenueCat will answer for this customer. */
    answer(appUserId: string, response: Record<string, unknown>, options?: { originalAppUserId?: string }): void;
    /** Make RevenueCat unreachable for every customer. */
    failWith(reason: ConstructorParameters<typeof RevenueCatUnavailableError>[0]): void;
    recover(): void;
};

export function createFakeRevenueCat(): FakeRevenueCat {
    const answers = new Map<string, VerifiedSubscriber>();
    let failure: RevenueCatUnavailableError | null = null;
    const calls: string[] = [];
    let configured = true;

    return {
        calls,
        setConfigured(value: boolean) {
            configured = value;
        },
        verifier: {
            isConfigured: () => configured,
            async verifyCustomer(appUserId: string) {
                calls.push(appUserId);
                if (failure) throw failure;
                return (
                    answers.get(appUserId) ??
                    normalizeSubscriber(subscriberResponseSchema.parse(rcSubscriberResponse({ noEntitlement: true, originalAppUserId: appUserId })), {
                        appUserId,
                        entitlementId: "pro",
                        acceptSandbox: true,
                        receivedAt: new Date(),
                    })
                );
            },
        },
        answer(appUserId, response, options = {}) {
            const subscriber = (response.subscriber ?? {}) as Record<string, unknown>;
            subscriber.original_app_user_id = options.originalAppUserId ?? appUserId;
            answers.set(
                appUserId,
                normalizeSubscriber(subscriberResponseSchema.parse(response), {
                    appUserId,
                    entitlementId: "pro",
                    acceptSandbox: true,
                    receivedAt: new Date(),
                })
            );
        },
        failWith(reason) {
            failure = new RevenueCatUnavailableError(reason, reason !== "unauthorized" && reason !== "not_configured");
        },
        recover() {
            failure = null;
        },
    };
}

export type RcEventInput = {
    id?: string;
    type?: string;
    appUserId?: string;
    originalAppUserId?: string | null;
    eventTimestampMs?: number;
    expirationMs?: number | null;
    graceMs?: number;
    transactionId?: string;
    originalTransactionId?: string;
    store?: string;
    environment?: string;
    periodType?: string;
    entitlementIds?: string[] | null;
    productId?: string;
    cancelReason?: string;
    expirationReason?: string;
    extra?: Record<string, unknown>;
};

/** A RevenueCat webhook body (`{ api_version, event }`) with sensible defaults. */
export function rcWebhookBody(input: RcEventInput = {}): { api_version: string; event: Record<string, unknown> } {
    const timestamp = input.eventTimestampMs ?? Date.now();
    const appUserId = input.appUserId ?? randomUUID();
    const event: Record<string, unknown> = {
        id: input.id ?? randomUUID(),
        type: input.type ?? "INITIAL_PURCHASE",
        event_timestamp_ms: timestamp,
        app_user_id: appUserId,
        original_app_user_id: input.originalAppUserId === undefined ? appUserId : input.originalAppUserId,
        aliases: [appUserId],
        product_id: input.productId ?? PRO_PRODUCT,
        entitlement_ids: input.entitlementIds === undefined ? ["pro"] : input.entitlementIds,
        period_type: input.periodType ?? "NORMAL",
        purchased_at_ms: timestamp - 1000,
        expiration_at_ms: input.expirationMs === undefined ? timestamp + 30 * DAY : input.expirationMs,
        store: input.store ?? "APP_STORE",
        environment: input.environment ?? "PRODUCTION",
        transaction_id: input.transactionId ?? "2000000222",
        original_transaction_id: input.originalTransactionId ?? "2000000222",
        subscriber_attributes: { $email: { value: "person@example.com" } },
    };
    if (input.graceMs !== undefined) event.grace_period_expiration_at_ms = timestamp + input.graceMs;
    if (input.cancelReason) event.cancel_reason = input.cancelReason;
    if (input.expirationReason) event.expiration_reason = input.expirationReason;
    Object.assign(event, input.extra ?? {});
    return { api_version: "1.0", event };
}

/* ------------------------------------------------------------------------------------------------------------- */
/* Stripe fake                                                                                                    */
/* ------------------------------------------------------------------------------------------------------------- */

export type FakeStripeState = {
    subscriptions: Map<string, Stripe.Subscription>;
    charges: Map<string, Stripe.Charge>;
    /** payment_intent id -> invoice id */
    invoiceForPaymentIntent: Map<string, string>;
    /** invoice id -> subscription id */
    subscriptionForInvoice: Map<string, string>;
    customersCreated: Array<Record<string, unknown>>;
    sessionsCreated: Array<Record<string, unknown>>;
    /** The Stripe Prices that exist in the fake account, by id. */
    prices: Map<string, Record<string, unknown>>;
    /** Customer ids Stripe answers "No such customer" for (an id from the other mode or another account). */
    missingCustomers: Set<string>;
    /** Customer ids Stripe reports as deleted. */
    deletedCustomers: Set<string>;
    /** The request options of each customer creation (idempotency key, timeout). */
    customerCreateOptions: Array<Record<string, unknown>>;
    /** Make Stripe unreachable for API reads. */
    down: boolean;
    retrieveCalls: string[];
};

/** A yearly USD Stripe Price, as Stripe returns it. */
export function fakeStripePrice(id: string, unitAmount: number | null, overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        id,
        object: "price",
        active: true,
        currency: "usd",
        type: "recurring",
        billing_scheme: "per_unit",
        unit_amount: unitAmount,
        recurring: { interval: "year", interval_count: 1, usage_type: "licensed" },
        ...overrides,
    };
}

/** The Prices the test configuration points at: the regular $49 one and a $1 one for temporary pricing. */
export const TEST_REGULAR_PRICE_ID = "price_test_annual";
export const TEST_TEMPORARY_PRICE_ID = "price_test_temporary_one_dollar";
const seedPrices = (prices: Map<string, Record<string, unknown>>) => {
    prices.clear();
    prices.set(TEST_REGULAR_PRICE_ID, fakeStripePrice(TEST_REGULAR_PRICE_ID, 4900));
    prices.set(TEST_TEMPORARY_PRICE_ID, fakeStripePrice(TEST_TEMPORARY_PRICE_ID, 100));
};

/** A real Stripe client (so webhook signatures are verified by Stripe's own code) with its network calls replaced. */
export function createFakeStripe(): { stripe: Stripe; state: FakeStripeState } {
    const state: FakeStripeState = {
        subscriptions: new Map(),
        charges: new Map(),
        invoiceForPaymentIntent: new Map(),
        subscriptionForInvoice: new Map(),
        customersCreated: [],
        sessionsCreated: [],
        prices: new Map(),
        missingCustomers: new Set(),
        deletedCustomers: new Set(),
        customerCreateOptions: [],
        down: false,
        retrieveCalls: [],
    };
    /** Like Stripe: the same idempotency key answers with the same customer instead of creating another. */
    const customersByKey = new Map<string, string>();
    seedPrices(state.prices);
    const stripe = new Stripe("sk_test_fake_key_for_tests_only");
    const fake = stripe as unknown as Record<string, unknown>;
    const unreachable = () => new Error("Stripe is unreachable");

    fake.subscriptions = {
        retrieve: async (id: string) => {
            state.retrieveCalls.push(id);
            if (state.down) throw unreachable();
            const subscription = state.subscriptions.get(id);
            if (!subscription) throw new Error(`No such subscription: ${id}`);
            return subscription;
        },
    };
    fake.charges = {
        retrieve: async (id: string) => {
            if (state.down) throw unreachable();
            const charge = state.charges.get(id);
            if (!charge) throw new Error(`No such charge: ${id}`);
            return charge;
        },
    };
    fake.invoicePayments = {
        list: async (params: { payment: { payment_intent: string } }) => {
            if (state.down) throw unreachable();
            const invoiceId = state.invoiceForPaymentIntent.get(params.payment.payment_intent);
            return { data: invoiceId ? [{ invoice: invoiceId }] : [] };
        },
    };
    fake.invoices = {
        retrieve: async (id: string) => {
            if (state.down) throw unreachable();
            const subscriptionId = state.subscriptionForInvoice.get(id);
            return { id, parent: { subscription_details: { subscription: subscriptionId } } };
        },
    };
    fake.prices = {
        retrieve: async (id: string) => {
            if (state.down) throw unreachable();
            const price = state.prices.get(id);
            if (!price) throw Object.assign(new Error(`No such price: '${id}'`), { code: "resource_missing" });
            return price;
        },
    };
    fake.customers = {
        create: async (params: Record<string, unknown>, options: Record<string, unknown> = {}) => {
            if (state.down) throw unreachable();
            const key = typeof options.idempotencyKey === "string" ? options.idempotencyKey : null;
            state.customerCreateOptions.push(options);
            const known = key ? customersByKey.get(key) : undefined;
            if (known && state.customersCreated.length > 0) return { id: known };
            state.customersCreated.push(params);
            const id = `cus_${randomUUID().slice(0, 8)}`;
            if (key) customersByKey.set(key, id);
            return { id };
        },
        retrieve: async (id: string) => {
            if (state.down) throw unreachable();
            if (state.missingCustomers.has(id)) throw Object.assign(new Error(`No such customer: '${id}'`), { code: "resource_missing" });
            return state.deletedCustomers.has(id) ? { id, deleted: true } : { id };
        },
    };
    fake.checkout = {
        sessions: {
            create: async (params: Record<string, unknown>) => {
                if (state.down) throw unreachable();
                state.sessionsCreated.push(params);
                return { url: "https://checkout.stripe.com/c/pay/cs_test_fake" };
            },
        },
    };
    return { stripe, state };
}

export type StripeSubscriptionInput = {
    id?: string;
    customerId: string;
    status?: Stripe.Subscription.Status;
    periodEndMs?: number;
    cancelAtPeriodEnd?: boolean;
    latestInvoiceId?: string;
    metadataUserId?: string | null;
    priceId?: string;
    /** As Stripe reports it. Left out unless a test is about Test mode versus Live mode. */
    livemode?: boolean;
};

export function stripeSubscription(input: StripeSubscriptionInput): Stripe.Subscription {
    const periodEnd = Math.floor((input.periodEndMs ?? Date.now() + 30 * DAY) / 1000);
    return {
        id: input.id ?? "sub_test_1",
        object: "subscription",
        ...(input.livemode === undefined ? {} : { livemode: input.livemode }),
        customer: input.customerId,
        status: input.status ?? "active",
        cancel_at_period_end: input.cancelAtPeriodEnd ?? false,
        latest_invoice: input.latestInvoiceId ?? "in_test_1",
        metadata: input.metadataUserId === null ? {} : { userId: input.metadataUserId ?? "" },
        items: { data: [{ price: { id: input.priceId ?? "price_test_annual" }, quantity: 1, current_period_end: periodEnd }] },
    } as unknown as Stripe.Subscription;
}

/** Builds a signed Stripe webhook request the way Stripe does. */
export function signedStripeEvent(
    stripe: Stripe,
    event: { id?: string; type: string; object: unknown; created?: number; livemode?: boolean }
): { payload: string; signature: string } {
    const payload = JSON.stringify({
        id: event.id ?? `evt_${randomUUID().slice(0, 12)}`,
        object: "event",
        type: event.type,
        created: event.created ?? Math.floor(Date.now() / 1000),
        data: { object: event.object },
        ...(event.livemode === undefined ? {} : { livemode: event.livemode }),
    });
    const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: STRIPE_WEBHOOK_SECRET });
    return { payload, signature };
}

/* ------------------------------------------------------------------------------------------------------------- */
/* Harness                                                                                                        */
/* ------------------------------------------------------------------------------------------------------------- */

export type BillingHarness = {
    app: FastifyInstance;
    database: TestDatabase;
    rc: FakeRevenueCat;
    stripe: ReturnType<typeof createFakeStripe>;
    /** Everything the server logged, as one string (for "this secret never appears" assertions). */
    logs(): string;
    createUser(input?: { email?: string; status?: string; role?: "user" | "admin"; name?: string }): Promise<{ id: string; email: string; role: string }>;
    tokenFor(user: { id: string; email: string; role?: string }): string;
    authHeaders(user: { id: string; email: string; role?: string }): Record<string, string>;
    /** An authenticated request. `user` null sends no token. */
    request(method: "GET" | "POST" | "PATCH", url: string, user: { id: string; email: string; role?: string } | null, body?: unknown): Promise<LightMyRequestResponse>;
    /** Waits for background work the app started (the backfill). */
    settleBackground(): Promise<void>;
    sync(user: { id: string; email: string }, body?: Record<string, unknown>): Promise<LightMyRequestResponse>;
    me(user: { id: string; email: string }): Promise<Record<string, any>>;
    webhook(body: unknown, authorization?: string | null): Promise<LightMyRequestResponse>;
    ledger(): Promise<Array<Record<string, any>>>;
    billingEvents(provider?: string): Promise<Array<Record<string, any>>>;
    reset(): Promise<void>;
    close(): Promise<void>;
};

export async function createBillingHarness(
    options: { webhookAuth?: string | undefined; stripeWebhookSecret?: string | undefined; pricing?: SubscriptionPricing; stripe?: StripeSettings } = {}
): Promise<BillingHarness> {
    const database = await createTestDatabase();
    const logLines: string[] = [];
    const app = Fastify({
        logger: { level: "trace", stream: { write: (line: string) => void logLines.push(line) } },
    });
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    await app.register(fastifyRawBody, { field: "rawBody", global: false, runFirst: true, encoding: false });

    app.decorate("db", database.db);
    // Without it the environment's settings apply: Test mode under the tests.
    if (options.stripe) app.decorate("stripeSettings", options.stripe);
    await app.register(authPlugin);
    await app.register(errorHandlerPlugin);

    const rc = createFakeRevenueCat();
    app.decorate("revenueCat", rc.verifier);
    const stripe = createFakeStripe();

    await app.register(entitlementRoutes, { prefix: "/api/v1/entitlements" });
    await app.register(reportSyncRoutes, { prefix: "/api/v1" });
    await app.register(revenueCatWebhookRoutes, {
        prefix: "/api/v1/revenuecat",
        webhookAuth: "webhookAuth" in options ? options.webhookAuth : WEBHOOK_AUTH,
        entitlementId: "pro",
        acceptSandbox: true,
    });
    const background: Array<Promise<unknown>> = [];
    await app.register(billingAdminRoutes, {
        prefix: "/api/v1/admin/billing",
        schedule: (task) => {
            background.push(task().catch(() => undefined));
        },
    });
    await app.register(stripeRoutes, {
        prefix: "/api/v1/stripe",
        createStripe: () => stripe.stripe,
        webhookSecret: "stripeWebhookSecret" in options ? options.stripeWebhookSecret : STRIPE_WEBHOOK_SECRET,
        ...(options.pricing ? { pricing: options.pricing } : {}),
    });
    await app.register(pricingRoutes, { prefix: "/api/v1/pricing", ...(options.pricing ? { pricing: options.pricing } : {}) });
    await app.ready();

    const tokenFor = (user: { id: string; email: string; role?: string }) =>
        app.jwt.sign({ sub: user.id, role: (user.role ?? "user") as "user" | "admin", email: user.email });
    const authHeaders = (user: { id: string; email: string; role?: string }) => ({ authorization: `Bearer ${tokenFor(user)}` });

    const harness: BillingHarness = {
        app,
        database,
        rc,
        stripe,
        logs: () => logLines.join(""),
        async createUser(input = {}) {
            const email = input.email ?? `user-${randomUUID().slice(0, 8)}@example.com`;
            const role = input.role ?? "user";
            const name = (input.name ?? "Test User").replace(/'/g, "''");
            const [row] = await database.rows<{ id: string }>(
                `INSERT INTO users (name, email, password_hash, status, is_email_verified, role)
                 VALUES ('${name}', '${email}', 'not-a-real-hash', '${input.status ?? "active"}', true, '${role}') RETURNING id`
            );
            return { id: row!.id, email, role };
        },
        tokenFor,
        authHeaders,
        request(method, url, user, body) {
            return app.inject({
                method,
                url,
                headers: { ...(user ? authHeaders(user) : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
                ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
            });
        },
        async settleBackground() {
            await Promise.all(background.splice(0));
        },
        sync(user, body = { action: "purchase" }) {
            return app.inject({
                method: "POST",
                url: "/api/v1/entitlements/revenuecat/sync",
                headers: { ...authHeaders(user), "content-type": "application/json" },
                payload: JSON.stringify(body),
            });
        },
        async me(user) {
            const response = await app.inject({ method: "GET", url: "/api/v1/entitlements/me", headers: authHeaders(user) });
            if (response.statusCode !== 200) throw new Error(`/me answered ${response.statusCode}: ${response.body}`);
            return response.json();
        },
        webhook(body, authorization = WEBHOOK_AUTH) {
            return app.inject({
                method: "POST",
                url: "/api/v1/revenuecat/webhook",
                headers: {
                    "content-type": "application/json",
                    ...(authorization === null ? {} : { authorization }),
                },
                payload: JSON.stringify(body),
            });
        },
        ledger: () =>
            database.rows(
                `SELECT * FROM store_entitlements ORDER BY created_at, original_transaction_id`
            ),
        billingEvents: (provider) =>
            database.rows(
                `SELECT * FROM billing_events ${provider ? `WHERE provider = '${provider}'` : ""} ORDER BY processed_at, event_id`
            ),
        async reset() {
            await database.exec(
                `TRUNCATE TABLE billing_transactions, rc_backfill_runs, rc_unmatched_customers, audit_logs, store_entitlements, revenuecat_subscriptions, billing_events, stripe_subscriptions, stripe_customers, users RESTART IDENTITY CASCADE`
            );
            rc.recover();
            rc.setConfigured(true);
            await Promise.all(background.splice(0));
            rc.calls.length = 0;
            logLines.length = 0;
            stripe.state.subscriptions.clear();
            stripe.state.charges.clear();
            stripe.state.invoiceForPaymentIntent.clear();
            stripe.state.subscriptionForInvoice.clear();
            stripe.state.customersCreated.length = 0;
            stripe.state.sessionsCreated.length = 0;
            stripe.state.retrieveCalls.length = 0;
            seedPrices(stripe.state.prices);
            stripe.state.missingCustomers.clear();
            stripe.state.deletedCustomers.clear();
            stripe.state.customerCreateOptions.length = 0;
            stripe.state.down = false;
        },
        async close() {
            await app.close();
            await database.close();
        },
    };
    return harness;
}
