import "../stripe/stripe.test-env";
import "../shopify/shopify.test-env";

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { createBillingHarness, DAY, RC_SECRET_KEY, stripeSubscription, WEBHOOK_AUTH, type BillingHarness } from "../revenuecat/revenuecat.test-env";
import { HOUR, makeAdmin, rcEvent, rcPurchase, sendStripe, stripeInvoice, stripeSubscribe, type TestUser } from "./billing.test-fixtures";

let h: BillingHarness;
let admin: TestUser;

before(async () => {
    h = await createBillingHarness();
});
after(async () => {
    await h.close();
});
beforeEach(async () => {
    await h.reset();
    admin = await makeAdmin(h);
});

const BASE = "/api/v1/admin/billing";
const get = (path: string, user: TestUser | null = admin) => h.request("GET", `${BASE}${path}`, user);

/** Eight subscriptions across both providers, in every state the console has to show. */
async function seedDataset() {
    const now = Date.now();
    const users = {
        alice: await h.createUser({ name: "Alice Anderson", email: "alice@example.com" }),
        bob: await h.createUser({ name: "Bob Brown", email: "bob@example.com" }),
        carol: await h.createUser({ name: "Carol Clark", email: "carol@example.com" }),
        dave: await h.createUser({ name: "Dave Davis", email: "dave@example.com" }),
        erin: await h.createUser({ name: "Erin Evans", email: "erin@example.com" }),
        frank: await h.createUser({ name: "Frank Foster", email: "frank@example.com" }),
        grace: await h.createUser({ name: "Grace Green", email: "grace@example.com" }),
        heidi: await h.createUser({ name: "Heidi Hall", email: "heidi@example.com" }),
    };

    // RevenueCat: iOS active, with the take-home share RevenueCat reports.
    await rcPurchase(h, { user: users.alice, transactionId: "RC-A-1", price: 49.99, currency: "USD", takehome: 0.7, eventAt: now - 3 * DAY });
    // RevenueCat: Android, paid in euros, with a USD-normalised price.
    await rcPurchase(h, { user: users.bob, transactionId: "RC-B-1", store: "PLAY_STORE", productId: "healthage_pro_android", price: 45, currency: "EUR", priceUsd: 49, eventAt: now - 10 * DAY });
    // RevenueCat: voluntarily cancelled: auto-renew off, access continues.
    await rcPurchase(h, { user: users.carol, transactionId: "RC-C-1", price: 49.99, currency: "USD", eventAt: now - 20 * DAY });
    await rcEvent(h, { type: "CANCELLATION", cancelReason: "UNSUBSCRIBE", appUserId: users.carol.id, transactionId: "RC-C-1", originalTransactionId: "RC-C-1", eventTimestampMs: now - 19 * DAY, expirationMs: now + 300 * DAY });
    // RevenueCat: refunded through customer support (RevenueCat reports a negative price).
    await rcPurchase(h, { user: users.dave, transactionId: "RC-D-1", price: 49.99, currency: "USD", eventAt: now - 30 * DAY });
    await rcEvent(h, {
        type: "CANCELLATION",
        cancelReason: "CUSTOMER_SUPPORT",
        appUserId: users.dave.id,
        transactionId: "RC-D-1",
        originalTransactionId: "RC-D-1",
        eventTimestampMs: now - 29 * DAY,
        extra: { price: -49.99, price_in_purchased_currency: -49.99, currency: "USD" },
    });
    // RevenueCat: its period ran out and no EXPIRATION event was ever received.
    await rcPurchase(h, { user: users.grace, transactionId: "RC-G-1", price: 49.99, currency: "USD", eventAt: now - 40 * DAY, expiresInMs: 30 * DAY });

    // Stripe: active, cancelling at period end, and ended.
    await stripeSubscribe(h, users.erin, { subscriptionId: "sub_erin", invoiceId: "in_erin_1" });
    await stripeSubscribe(h, users.frank, { subscriptionId: "sub_frank", invoiceId: "in_frank_1", cancelAtPeriodEnd: true });
    await stripeSubscribe(h, users.heidi, { subscriptionId: "sub_heidi", invoiceId: "in_heidi_1", status: "canceled" });

    return users;
}

const listAll = async (query = "") => {
    const response = await get(`/subscriptions?pageSize=100${query ? `&${query}` : ""}`);
    assert.equal(response.statusCode, 200, response.body);
    return response.json() as { total: number; items: Array<Record<string, any>> };
};

const byEmail = (items: Array<Record<string, any>>, email: string) => items.find((item) => item.user?.email === email)!;

describe("admin authorization", () => {
    const routes: Array<[string, string, unknown?]> = [
        ["GET", "/summary"],
        ["GET", "/filters"],
        ["GET", "/subscriptions"],
        ["GET", "/subscriptions/export"],
        ["GET", "/subscriptions/revenuecat/00000000-0000-4000-8000-000000000001"],
        ["GET", "/transactions"],
        ["GET", "/transactions/export"],
        ["GET", "/revenuecat/backfill"],
        ["POST", "/revenuecat/backfill", { scope: "known_users" }],
        ["GET", "/revenuecat/unmatched"],
        ["PATCH", "/revenuecat/unmatched/00000000-0000-4000-8000-000000000001", { status: "reviewed" }],
    ];

    it("rejects a guest on every route", async () => {
        for (const [method, path, body] of routes) {
            const response = await h.request(method as "GET", `${BASE}${path}`, null, body);
            assert.equal(response.statusCode, 401, `${method} ${path}`);
        }
    });

    it("rejects a signed-in customer (not an admin) on every route, and starts nothing", async () => {
        const customer = await h.createUser();
        for (const [method, path, body] of routes) {
            const response = await h.request(method as "GET", `${BASE}${path}`, customer, body);
            assert.equal(response.statusCode, 403, `${method} ${path}`);
        }
        assert.deepEqual(await h.database.rows(`SELECT * FROM rc_backfill_runs`), [], "no backfill was started");
        assert.deepEqual(await h.database.rows(`SELECT * FROM audit_logs WHERE action LIKE 'billing.%'`), []);
    });

    it("rejects a deactivated admin and a forged role", async () => {
        const disabled = await h.createUser({ role: "admin", status: "disabled" });
        assert.equal((await get("/summary", disabled)).statusCode, 401);

        const forged = await h.app.inject({ method: "GET", url: `${BASE}/summary`, headers: { authorization: "Bearer not-a-token" } });
        assert.equal(forged.statusCode, 401);
    });

    it("lets an admin read every GET route", async () => {
        for (const [method, path] of routes.filter(([method]) => method === "GET")) {
            if (path.includes("/subscriptions/revenuecat/")) continue; // an unknown id is a 404, covered below
            const response = await get(path);
            assert.equal(response.statusCode, 200, `${method} ${path}: ${response.body.slice(0, 120)}`);
        }
    });

    it("never returns a provider credential or a webhook secret in any response", async () => {
        await seedDataset();
        for (const path of ["/summary", "/subscriptions", "/transactions", "/revenuecat/backfill", "/subscriptions/export", "/transactions/export"]) {
            const response = await get(path);
            assert.ok(!response.body.includes(RC_SECRET_KEY), path);
            assert.ok(!response.body.includes(WEBHOOK_AUTH), path);
            assert.doesNotMatch(response.body, /sk_(test|live)_/, path);
        }
    });
});

describe("subscription list: filters, search, sort and pagination (server side)", () => {
    it("lists both providers in one vocabulary, with every field the console shows", async () => {
        await seedDataset();
        const { total, items } = await listAll();
        assert.equal(total, 8);
        assert.deepEqual([...new Set(items.map((item) => item.provider))].sort(), ["revenuecat", "stripe"]);
        const alice = byEmail(items, "alice@example.com");
        assert.equal(alice.user.name, "Alice Anderson");
        assert.equal(alice.productId, "healthage_pro_annual");
        assert.equal(alice.platform, "ios");
        assert.equal(alice.status, "active");
        assert.equal(alice.price, "49.99");
        assert.equal(alice.currency, "USD");
        assert.ok(alice.providerCustomerId && alice.providerSubscriptionId);
        assert.ok(alice.purchasedAt && alice.expiresAt);
    });

    it("filters by provider, platform and status", async () => {
        await seedDataset();
        assert.equal((await listAll("provider=revenuecat")).total, 5);
        assert.equal((await listAll("provider=stripe")).total, 3);
        assert.equal((await listAll("platform=ios")).total, 4);
        assert.equal((await listAll("platform=android")).total, 1);
        assert.equal((await listAll("platform=web_desktop")).total, 3);
        assert.equal((await listAll("platform=macos")).total, 0);
        assert.equal((await listAll("status=active")).total, 3);
        assert.equal((await listAll("status=cancelled")).total, 2);
        assert.equal((await listAll("status=expired")).total, 2);
        assert.equal((await listAll("status=refunded")).total, 1);
        assert.equal((await listAll("provider=stripe&status=cancelled")).total, 1, "filters combine");
    });

    it("filters by product", async () => {
        await seedDataset();
        assert.equal((await listAll("product=healthage_pro_android")).total, 1);
        assert.equal((await listAll("product=price_test_annual")).total, 3);
        assert.equal((await listAll("product=healthage_pro_annual")).total, 4);
        const options = (await get("/filters")).json();
        assert.deepEqual(options.products, ["healthage_pro_android", "healthage_pro_annual", "price_test_annual"]);
    });

    it("searches by name, email and user id, case-insensitively, and treats wildcards literally", async () => {
        const users = await seedDataset();
        assert.equal((await listAll("q=alice")).total, 1);
        assert.equal((await listAll("q=ALICE%20ANDERSON")).total, 1);
        assert.equal((await listAll("q=bob@example")).total, 1);
        assert.equal((await listAll(`q=${users.carol.id}`)).total, 1, "a user id");
        assert.equal((await listAll("q=%25")).total, 0, "a typed % is not a wildcard");
        assert.equal((await listAll("q=a_ice")).total, 0, "a typed _ is not a single-character wildcard (it would match alice)");
        assert.equal((await listAll("q=nobody-matches-this")).total, 0);
    });

    it("is not injectable: hostile search text finds nothing and changes nothing", async () => {
        await seedDataset();
        for (const hostile of ["'; DROP TABLE users; --", "\" OR 1=1 --", "x') UNION SELECT * FROM users --", "\\"]) {
            const response = await get(`/subscriptions?q=${encodeURIComponent(hostile)}`);
            assert.equal(response.statusCode, 200, hostile);
            assert.equal(response.json().total, 0, hostile);
        }
        assert.equal((await h.database.rows(`SELECT count(*)::int AS n FROM users`))[0]!.n, 9);
    });

    it("filters by purchase date and expiration date, a date-only end meaning the end of that day", async () => {
        await seedDataset();
        const day = (offset: number) => new Date(Date.now() - offset * DAY).toISOString().slice(0, 10);

        // RevenueCat purchases: Alice 3 days ago, Bob 10, Carol 20, Dave 30, Grace 40.
        const recent = await listAll(`provider=revenuecat&purchasedFrom=${day(12)}&purchasedTo=${day(0)}`);
        assert.deepEqual(recent.items.map((item) => item.user.name).sort(), ["Alice Anderson", "Bob Brown"]);

        const exactDay = await listAll(`provider=revenuecat&purchasedFrom=${day(3)}&purchasedTo=${day(3)}`);
        assert.deepEqual(exactDay.items.map((item) => item.user.name), ["Alice Anderson"], "from and to on the same day includes that whole day");

        const old = await listAll(`provider=revenuecat&purchasedTo=${day(25)}`);
        assert.deepEqual(old.items.map((item) => item.user.name).sort(), ["Dave Davis", "Grace Green"]);

        // Expiry: Grace's period ended 10 days ago; the others run on.
        const expired = await listAll(`provider=revenuecat&expiresTo=${day(5)}`);
        assert.deepEqual(expired.items.map((item) => item.user.name), ["Grace Green"]);
    });

    it("paginates on the server: pages are disjoint, complete and stable, and a page past the end is empty", async () => {
        await seedDataset();
        const seen: string[] = [];
        for (let page = 1; page <= 3; page += 1) {
            const response = await get(`/subscriptions?pageSize=3&page=${page}`);
            const body = response.json();
            assert.equal(body.total, 8);
            assert.equal(body.page, page);
            assert.equal(body.pageSize, 3);
            assert.equal(body.items.length, page < 3 ? 3 : 2);
            seen.push(...body.items.map((item: any) => item.id));
        }
        assert.equal(new Set(seen).size, 8, "no row twice, none missing");

        const beyond = (await get("/subscriptions?pageSize=3&page=4")).json();
        assert.deepEqual(beyond.items, []);
        assert.equal(beyond.total, 8, "the total still reports the whole filtered set");

        const again = (await get("/subscriptions?pageSize=3&page=2")).json();
        const first = (await get("/subscriptions?pageSize=3&page=2")).json();
        assert.deepEqual(again.items.map((item: any) => item.id), first.items.map((item: any) => item.id), "stable order");
    });

    it("sorts by the requested key", async () => {
        await seedDataset();
        const ascending = (await listAll("provider=revenuecat&sort=purchased_asc")).items.map((item) => item.purchasedAt);
        assert.deepEqual(ascending, [...ascending].sort());
        const byUser = (await listAll("sort=user_asc")).items.map((item) => item.user.name);
        assert.deepEqual(byUser, [...byUser].sort((a, b) => a.localeCompare(b)));
    });

    it("rejects invalid parameters with a 400 instead of guessing", async () => {
        const bad = [
            "page=0",
            "page=abc",
            "pageSize=0",
            "pageSize=101",
            "pageSize=100000",
            "provider=paypal",
            "platform=windows",
            "status=gone",
            "sort=password",
            "purchasedFrom=yesterday",
            "purchasedFrom=2026-12-31&purchasedTo=2026-01-01",
            "expiresFrom=2026-12-31&expiresTo=2026-01-01",
            `q=${"x".repeat(200)}`,
            "sandbox=maybe",
        ];
        for (const query of bad) {
            const response = await get(`/subscriptions?${query}`);
            assert.equal(response.statusCode, 400, query);
        }
    });
});

describe("subscription status and dates", () => {
    it("a cancellation is NOT an expiration: access continues to the end of the paid period", async () => {
        await seedDataset();
        const { items } = await listAll();
        const carol = byEmail(items, "carol@example.com");
        assert.equal(carol.status, "cancelled");
        assert.equal(carol.hasAccess, true);
        assert.equal(carol.autoRenewing, false);
        assert.ok(carol.cancelledAt, "when it was cancelled");
        assert.ok(new Date(carol.expiresAt).getTime() > Date.now(), "still paid through");

        const frank = byEmail(items, "frank@example.com");
        assert.equal(frank.provider, "stripe");
        assert.equal(frank.status, "cancelled", "Stripe cancel_at_period_end is a cancellation, not an expiry");
        assert.equal(frank.hasAccess, true);
        assert.equal(frank.autoRenewing, false);
    });

    it("expired only when the provider said it ended, or the paid period has run out", async () => {
        await seedDataset();
        const { items } = await listAll();
        const heidi = byEmail(items, "heidi@example.com");
        assert.equal(heidi.status, "expired", "Stripe says the subscription is canceled (ended)");
        assert.equal(heidi.providerStatus, "canceled", "the provider's own word is kept alongside");
        assert.equal(heidi.hasAccess, false);

        const grace = byEmail(items, "grace@example.com");
        assert.equal(grace.status, "expired", "the period ran out even though no EXPIRATION event ever arrived");
        assert.equal(grace.providerStatus, "active", "the stored state is shown honestly next to it");
        assert.equal(grace.hasAccess, false);
    });

    it("a refund is shown as refunded with no access, and a past-due Stripe subscription is a billing issue", async () => {
        const users = await seedDataset();
        const dave = byEmail((await listAll()).items, "dave@example.com");
        assert.equal(dave.status, "refunded");
        assert.equal(dave.hasAccess, false);

        const pastDue = await h.createUser({ name: "Past Due", email: "pastdue@example.com" });
        await stripeSubscribe(h, pastDue, { subscriptionId: "sub_pd", invoiceId: "in_pd", status: "past_due" });
        const row = byEmail((await listAll()).items, "pastdue@example.com");
        assert.equal(row.status, "billing_issue");
        assert.equal(row.hasAccess, false, "past_due grants nothing, exactly as the app's access check says");
        assert.ok(users);
    });

    it("what the console says about access is what the app's access check says, for every subscription", async () => {
        const users = await seedDataset();
        const { items } = await listAll();
        for (const user of Object.values(users)) {
            const subscription = items.find((item) => item.user?.id === user.id)!;
            const entitlement = await h.me(user);
            assert.equal(subscription.hasAccess, entitlement.hasAccess, `${user.email} (${subscription.status})`);
        }
    });

    it("shows dates exactly as the provider reported them, and null (Unavailable) where it did not", async () => {
        const user = await h.createUser({ email: "legacy@example.com", name: "Legacy Customer" });
        // A record from before purchase dates were kept: no purchase date, no transactions.
        await h.database.exec(
            `INSERT INTO store_entitlements (platform, store, original_transaction_id, product_id, entitlement_id, expires_at, is_active, owner_user_id, status)
             VALUES ('ios', 'app_store', 'LEGACY-1', 'healthage_pro_annual', 'pro', now() + interval '20 days', true, '${user.id}', 'active')`
        );
        const legacy = byEmail((await listAll()).items, "legacy@example.com");
        assert.equal(legacy.purchasedAt, null);
        assert.equal(legacy.price, null);
        assert.equal(legacy.currency, null);
        assert.equal(legacy.status, "active");

        const eventAt = Date.now() - 5 * DAY;
        const dated = await h.createUser({ email: "dated@example.com", name: "Dated Customer" });
        await rcPurchase(h, { user: dated, transactionId: "RC-DATED", price: 49.99, currency: "USD", eventAt });
        const row = byEmail((await listAll()).items, "dated@example.com");
        assert.equal(new Date(row.purchasedAt).getTime(), eventAt - 1000, "INITIAL_PURCHASE's purchased_at_ms");
        assert.equal(new Date(row.expiresAt).getTime(), eventAt + 365 * DAY);
    });

    it("keeps test purchases out unless asked", async () => {
        const user = await h.createUser({ email: "sandbox@example.com", name: "Sandbox Tester" });
        await rcPurchase(h, { user, transactionId: "RC-SB", price: 49.99, currency: "USD", environment: "SANDBOX" });
        assert.equal((await listAll()).total, 1, "a list shows it, flagged");
        assert.equal((await listAll()).items[0]!.isSandbox, true);
        assert.equal((await listAll("sandbox=exclude")).total, 0);
        assert.equal((await listAll("sandbox=only")).total, 1);
    });
});

describe("subscription detail", () => {
    it("shows the customer, the subscription, its transactions and its webhook / sync status", async () => {
        const users = await seedDataset();
        const alice = byEmail((await listAll()).items, "alice@example.com");
        const response = await get(`/subscriptions/revenuecat/${alice.id}`);
        assert.equal(response.statusCode, 200, response.body);
        const detail = response.json();

        assert.equal(detail.customer.id, users.alice.id);
        assert.equal(detail.customer.email, "alice@example.com");
        assert.equal(detail.customer.accountStatus, "active");
        assert.equal(detail.subscription.productId, "healthage_pro_annual");
        assert.equal(detail.subscription.entitlementId, "pro");
        assert.equal(detail.subscription.providerSubscriptionId, "RC-A-1");
        assert.equal(detail.transactions.length, 1);
        assert.equal(detail.transactions[0].amount, "49.99");
        assert.equal(detail.sync.lastSyncSource, "revenuecat_webhook");
        assert.ok(detail.sync.lastSyncedAt);
        assert.ok(detail.sync.lastWebhookAt);
        assert.deepEqual(detail.sync.recentEvents.map((event: any) => event.type), ["INITIAL_PURCHASE"]);
        assert.equal(detail.sync.recentEvents[0].status, "processed");
    });

    it("shows a Stripe subscription with its own events and keeps the two providers distinct", async () => {
        await seedDataset();
        const erin = byEmail((await listAll()).items, "erin@example.com");
        const detail = (await get(`/subscriptions/stripe/${erin.id}`)).json();
        assert.equal(detail.subscription.provider, "stripe");
        assert.equal(detail.subscription.platform, "web_desktop");
        assert.equal(detail.subscription.providerSubscriptionId, "sub_erin");
        assert.deepEqual(detail.transactions.map((tx: any) => tx.transactionId), ["in_erin_1"]);
        assert.ok(detail.sync.recentEvents.some((event: any) => event.type === "invoice.paid"));
        // The same record id under the wrong provider is not found.
        assert.equal((await get(`/subscriptions/revenuecat/${erin.id}`)).statusCode, 404);
    });

    it("answers 404 for an unknown subscription and 400 for a malformed id", async () => {
        assert.equal((await get("/subscriptions/stripe/00000000-0000-4000-8000-000000000009")).statusCode, 404);
        assert.equal((await get("/subscriptions/stripe/not-a-uuid")).statusCode, 400);
        assert.equal((await get("/subscriptions/paypal/00000000-0000-4000-8000-000000000009")).statusCode, 400);
    });

    it("an unmatched purchase shows no customer instead of inventing one", async () => {
        await rcPurchase(h, { user: "$RCAnonymousID:abc", transactionId: "RC-ANON", price: 49.99, currency: "USD" });
        const row = (await listAll()).items[0]!;
        assert.equal(row.user, null);
        const detail = (await get(`/subscriptions/revenuecat/${row.id}`)).json();
        assert.equal(detail.customer, null);
        assert.equal(detail.subscription.providerCustomerId, "$RCAnonymousID:abc");
    });
});

describe("transactions: mapping from the providers", () => {
    it("maps a RevenueCat purchase: gross in the purchase currency, the USD figure, and only the proceeds RevenueCat reports", async () => {
        await seedDataset();
        const { items } = (await get("/transactions?pageSize=100&provider=revenuecat")).json();
        const alice = items.find((tx: any) => tx.transactionId === "RC-A-1");
        assert.equal(alice.kind, "initial_purchase");
        assert.equal(alice.status, "completed");
        assert.equal(alice.amount, "49.99");
        assert.equal(alice.currency, "USD");
        assert.equal(alice.amountUsd, "49.99");
        assert.equal(alice.proceedsUsd, "34.993", "49.99 x the 0.7 take-home RevenueCat reported");
        assert.equal(alice.platform, "ios");
        assert.equal(alice.user.email, "alice@example.com");
        assert.equal(alice.refund, null);

        const bob = items.find((tx: any) => tx.transactionId === "RC-B-1");
        assert.equal(bob.amount, "45");
        assert.equal(bob.currency, "EUR", "kept in the currency it was paid in");
        assert.equal(bob.amountUsd, "49");
        assert.equal(bob.proceedsUsd, null, "no take-home reported means no proceeds figure, never an estimate");
        assert.equal(bob.platform, "android");
    });

    it("maps a RevenueCat refund as its own row, and marks the payment it refunded", async () => {
        await seedDataset();
        const { items } = (await get("/transactions?pageSize=100")).json();
        const refund = items.find((tx: any) => tx.kind === "refund");
        assert.equal(refund.provider, "revenuecat");
        assert.equal(refund.amount, null, "a refund row moves no gross money");
        assert.equal(refund.refund.amount, "49.99", "RevenueCat's negative price becomes a positive refunded amount");
        assert.equal(refund.refund.reason, "CUSTOMER_SUPPORT");
        assert.equal(refund.refund.ofTransaction, "RC-D-1");
        assert.ok(refund.refund.refundedAt);

        const payment = items.find((tx: any) => tx.transactionId === "RC-D-1" && tx.kind !== "refund");
        assert.equal(payment.status, "refunded");
        assert.equal(payment.amount, "49.99", "the gross amount is kept: gross, refund and net stay separate figures");
    });

    it("a reversed refund is kept on record as reversed and the payment is whole again", async () => {
        const user = await h.createUser();
        const now = Date.now();
        await rcPurchase(h, { user, transactionId: "RC-REV", price: 49.99, currency: "USD", eventAt: now - 5 * HOUR });
        await rcEvent(h, { type: "CANCELLATION", cancelReason: "CUSTOMER_SUPPORT", appUserId: user.id, transactionId: "RC-REV", originalTransactionId: "RC-REV", eventTimestampMs: now - 4 * HOUR, extra: { price: -49.99, price_in_purchased_currency: -49.99, currency: "USD" } });
        await rcEvent(h, { type: "REFUND_REVERSED", appUserId: user.id, transactionId: "RC-REV", originalTransactionId: "RC-REV", eventTimestampMs: now - 3 * HOUR });
        const { items } = (await get("/transactions?pageSize=100")).json();
        assert.equal(items.find((tx: any) => tx.kind === "refund").status, "reversed");
        assert.equal(items.find((tx: any) => tx.kind === "initial_purchase").status, "completed");
        const summary = (await get("/summary")).json();
        assert.equal(summary.refunds.recorded, 0, "a reversed refund is not counted");
    });

    it("a free trial is a trial start, not a purchase, and an amount RevenueCat never gave is null", async () => {
        const trial = await h.createUser();
        await rcPurchase(h, { user: trial, transactionId: "RC-TRIAL", price: 0, currency: "USD", periodType: "TRIAL" });
        const noPrice = await h.createUser();
        await rcPurchase(h, { user: noPrice, transactionId: "RC-NOPRICE" });
        const { items } = (await get("/transactions?pageSize=100")).json();
        assert.equal(items.find((tx: any) => tx.transactionId === "RC-TRIAL").kind, "trial_start");
        const unknown = items.find((tx: any) => tx.transactionId === "RC-NOPRICE");
        assert.equal(unknown.amount, null);
        assert.equal(unknown.currency, null);
        assert.equal(unknown.amountUsd, null);

        const summary = (await get("/summary")).json();
        assert.equal(summary.purchases.recorded, 1, "only the real purchase");
        assert.equal(summary.purchases.trialsStarted, 1);
        assert.equal(summary.purchases.withoutAmount, 1, "the purchase with no reported amount is counted as such");
    });

    it("maps a Stripe payment from its invoice: minor units to major, in the currency Stripe used", async () => {
        const user = await h.createUser({ email: "jp@example.com" });
        await stripeSubscribe(h, user, { subscriptionId: "sub_jp", invoiceId: "in_jp", amountPaid: 4900, currency: "jpy" });
        const eur = await h.createUser({ email: "eur@example.com" });
        await stripeSubscribe(h, eur, { subscriptionId: "sub_eur", invoiceId: "in_eur", amountPaid: 4500, currency: "eur" });
        const { items } = (await get("/transactions?pageSize=100&provider=stripe")).json();
        const jp = items.find((tx: any) => tx.transactionId === "in_jp");
        assert.equal(jp.amount, "4900", "yen have no minor unit");
        assert.equal(jp.currency, "JPY");
        const euro = items.find((tx: any) => tx.transactionId === "in_eur");
        assert.equal(euro.amount, "45");
        assert.equal(euro.currency, "EUR");
        assert.equal(euro.kind, "initial_purchase");
        assert.equal(euro.platform, "web_desktop");
        assert.equal(euro.productId, "price_test_annual");
        assert.equal(euro.proceedsUsd, null, "Stripe's invoice has no net proceeds: Unavailable, not estimated");
        assert.equal(euro.amountUsd, null);
    });

    it("records a Stripe renewal as a renewal and a partial refund as a refund that does not end access", async () => {
        const user = await h.createUser({ email: "renew@example.com" });
        const { customerId } = await stripeSubscribe(h, user, { subscriptionId: "sub_renew", invoiceId: "in_renew_1" });
        const renewal = await sendStripe(h, { type: "invoice.paid", object: stripeInvoice({ id: "in_renew_2", subscriptionId: "sub_renew", customerId, amountPaid: 4900, reason: "subscription_cycle" }) });
        assert.equal(renewal.statusCode, 200);

        h.stripe.state.invoiceForPaymentIntent.set("pi_renew", "in_renew_2");
        h.stripe.state.subscriptionForInvoice.set("in_renew_2", "sub_renew");
        const refund = await sendStripe(h, { type: "charge.refunded", object: { id: "ch_partial", refunded: false, amount_refunded: 1000, currency: "usd", payment_intent: "pi_renew", customer: customerId, livemode: true } });
        assert.equal(refund.statusCode, 200);

        const { items } = (await get("/transactions?pageSize=100&provider=stripe")).json();
        assert.equal(items.find((tx: any) => tx.transactionId === "in_renew_2").kind, "renewal");
        const partial = items.find((tx: any) => tx.transactionId === "ch_partial");
        assert.equal(partial.kind, "refund");
        assert.equal(partial.refund.amount, "10");
        assert.equal(partial.refund.ofTransaction, "in_renew_2");
        assert.equal((await h.me(user)).hasAccess, true, "a partial refund does not end access");
    });

    it("a Stripe payment for a customer we cannot match is still recorded, with no user", async () => {
        h.stripe.state.subscriptions.set("sub_stranger", stripeSubscription({ id: "sub_stranger", customerId: "cus_unknown", metadataUserId: null }));
        const stranger = await sendStripe(h, {
            type: "invoice.paid",
            object: stripeInvoice({ id: "in_stranger", subscriptionId: "sub_stranger", customerId: "cus_unknown", amountPaid: 4900 }),
        });
        assert.equal(stranger.statusCode, 200);
        const { items } = (await get("/transactions")).json();
        assert.equal(items.length, 1);
        assert.equal(items[0].user, null, "no account is invented for it");
        assert.equal(items[0].amount, "49");
        assert.deepEqual((await listAll()).items, [], "and it is not shown as anyone's subscription");
    });

    it("a Stripe event that cannot be read from Stripe is retried and records nothing in the meantime", async () => {
        const failing = await sendStripe(h, {
            type: "invoice.paid",
            object: stripeInvoice({ id: "in_unreadable", subscriptionId: "sub_not_in_stripe", customerId: "cus_x", amountPaid: 4900 }),
        });
        assert.equal(failing.statusCode, 500, "Stripe will deliver it again");
        assert.deepEqual((await get("/transactions")).json().items, []);
    });
});

describe("transactions list: filters and pagination", () => {
    it("filters by provider, platform, type, status, product, user and date", async () => {
        await seedDataset();
        const count = async (query: string) => ((await get(`/transactions?pageSize=100&${query}`)).json() as { total: number }).total;
        assert.equal(await count(""), 9, "8 payments and 1 refund");
        assert.equal(await count("provider=revenuecat"), 6);
        assert.equal(await count("provider=stripe"), 3);
        assert.equal(await count("platform=android"), 1);
        assert.equal(await count("kind=refund"), 1);
        assert.equal(await count("kind=initial_purchase"), 8);
        assert.equal(await count("status=refunded"), 1, "the refunded payment");
        assert.equal(await count("product=healthage_pro_android"), 1);
        assert.equal(await count("q=alice"), 1);
        assert.equal(await count("q=RC-C-1"), 1, "by transaction id");
        const day = (offset: number) => new Date(Date.now() - offset * DAY).toISOString().slice(0, 10);
        assert.equal(await count(`provider=revenuecat&from=${day(12)}&to=${day(0)}`), 2);
    });

    it("paginates and validates like the subscription list", async () => {
        await seedDataset();
        const first = (await get("/transactions?pageSize=4&page=1")).json();
        const third = (await get("/transactions?pageSize=4&page=3")).json();
        assert.equal(first.total, 9);
        assert.equal(first.items.length, 4);
        assert.equal(third.items.length, 1);
        assert.equal((await get("/transactions?pageSize=101")).statusCode, 400);
        assert.equal((await get("/transactions?kind=gift")).statusCode, 400);
        assert.equal((await get("/transactions?from=2026-12-31&to=2026-01-01")).statusCode, 400);
    });
});

describe("analytics summary", () => {
    it("counts subscriptions by what they actually are today", async () => {
        await seedDataset();
        const summary = (await get("/summary")).json();
        assert.equal(summary.subscriptions.total, 8);
        assert.equal(summary.subscriptions.active, 5, "everyone with access, including the two that will not renew");
        assert.equal(summary.subscriptions.cancelledWithAccess, 2);
        assert.equal(summary.subscriptions.expired, 2);
        assert.equal(summary.subscriptions.refunded, 1);
        assert.equal(summary.subscriptions.trialing, 0);
        assert.deepEqual(
            summary.subscriptions.breakdown.map((row: any) => `${row.provider}/${row.platform}:${row.active}/${row.total}`),
            ["revenuecat/android:1/1", "revenuecat/ios:2/4", "stripe/web_desktop:2/3"]
        );
    });

    it("keeps gross, refunds, net and proceeds apart, per currency, and never adds currencies together", async () => {
        await seedDataset();
        const { revenue, purchases, refunds } = (await get("/summary")).json();
        assert.equal(purchases.recorded, 8);
        assert.equal(refunds.recorded, 1);

        const usd = revenue.byCurrency.find((row: any) => row.currency === "USD");
        assert.equal(usd.payments, 7);
        assert.equal(usd.gross, "346.96", "RevenueCat 4 x 49.99 plus Stripe 3 x 49");
        assert.equal(usd.refunded, "49.99");
        assert.equal(usd.net, "296.97");
        assert.equal(usd.refunds, 1);

        const eur = revenue.byCurrency.find((row: any) => row.currency === "EUR");
        assert.equal(eur.gross, "45");
        assert.equal(eur.net, "45");
        assert.equal(revenue.byCurrency.length, 2, "two currencies, two lines: no blended total");

        assert.equal(revenue.providerReportedProceeds.usd, "34.993");
        assert.equal(revenue.providerReportedProceeds.reportedFor, 1);
        assert.equal(revenue.providerReportedProceeds.outOf, 8, "the figure says how little of the revenue it covers");

        // RevenueCat's USD-normalised price is reported separately and only for the rows that carry it.
        assert.equal(revenue.usd.gross, "248.96");
        assert.equal(revenue.usd.reportedFor, 5);
        assert.equal(revenue.usd.refunded, "49.99");
    });

    it("leaves test purchases out of every figure by default, and counts them when asked", async () => {
        const user = await h.createUser();
        await rcPurchase(h, { user, transactionId: "RC-SB", price: 49.99, currency: "USD", environment: "SANDBOX" });
        const live = (await get("/summary")).json();
        assert.equal(live.purchases.recorded, 0);
        assert.deepEqual(live.revenue.byCurrency, []);
        assert.equal(live.subscriptions.total, 0);
        const all = (await get("/summary?sandbox=include")).json();
        assert.equal(all.purchases.recorded, 1);
        assert.equal(all.revenue.byCurrency[0].gross, "49.99");
    });

    it("applies provider, platform and date filters to the money", async () => {
        await seedDataset();
        const stripe = (await get("/summary?provider=stripe")).json();
        assert.equal(stripe.purchases.recorded, 3);
        assert.equal(stripe.revenue.byCurrency[0].gross, "147");
        assert.equal(stripe.revenue.providerReportedProceeds.usd, null, "Stripe reports no proceeds: Unavailable");
        const android = (await get("/summary?platform=android")).json();
        assert.equal(android.revenue.byCurrency[0].currency, "EUR");

        const day = (offset: number) => new Date(Date.now() - offset * DAY).toISOString().slice(0, 10);
        const lastWeek = (await get(`/summary?provider=revenuecat&from=${day(7)}&to=${day(0)}`)).json();
        assert.equal(lastWeek.purchases.recorded, 1, "only Alice bought in the last week");
        assert.equal((await get("/summary?from=2026-12-31&to=2026-01-01")).statusCode, 400);
    });

    it("is empty and honest with no data", async () => {
        const summary = (await get("/summary")).json();
        assert.equal(summary.subscriptions.total, 0);
        assert.deepEqual(summary.revenue.byCurrency, []);
        assert.equal(summary.revenue.usd.gross, null, "no figure, not zero");
        assert.equal(summary.revenue.providerReportedProceeds.usd, null);
    });
});

describe("CSV export", () => {
    const parseCsv = (text: string): string[][] => {
        const rows: string[][] = [];
        let row: string[] = [];
        let cell = "";
        let quoted = false;
        for (let i = 0; i < text.length; i += 1) {
            const char = text[i]!;
            if (quoted) {
                if (char === '"' && text[i + 1] === '"') {
                    cell += '"';
                    i += 1;
                } else if (char === '"') quoted = false;
                else cell += char;
            } else if (char === '"') quoted = true;
            else if (char === ",") {
                row.push(cell);
                cell = "";
            } else if (char === "\r" && text[i + 1] === "\n") {
                row.push(cell);
                rows.push(row);
                row = [];
                cell = "";
                i += 1;
            } else cell += char;
        }
        if (cell !== "" || row.length > 0) {
            row.push(cell);
            rows.push(row);
        }
        return rows;
    };

    it("exports every subscription that matches the filters, as text/csv with a header row", async () => {
        await seedDataset();
        const response = await get("/subscriptions/export?provider=stripe");
        assert.equal(response.statusCode, 200);
        assert.match(String(response.headers["content-type"]), /^text\/csv/);
        assert.match(String(response.headers["content-disposition"]), /attachment; filename="healthage-subscriptions-\d{4}-\d{2}-\d{2}\.csv"/);
        const rows = parseCsv(response.body).filter((row) => row.length > 1);
        assert.equal(rows.length, 1 + 3, "a header and the 3 Stripe subscriptions, not just a page");
        const header = rows[0]!;
        assert.ok(header.includes("Provider") && header.includes("Status") && header.includes("User email"));
        assert.ok(rows.slice(1).every((row) => row[header.indexOf("Provider")] === "stripe"));
        assert.ok(rows.every((row) => row.length === header.length), "every row has every column");
    });

    it("exports the filtered transactions, with refunds in their own columns", async () => {
        await seedDataset();
        const rows = parseCsv((await get("/transactions/export?kind=refund")).body).filter((row) => row.length > 1);
        assert.equal(rows.length, 2);
        const header = rows[0]!;
        const refund = rows[1]!;
        assert.equal(refund[header.indexOf("Type")], "refund");
        assert.equal(refund[header.indexOf("Refund amount")], "49.99");
        assert.equal(refund[header.indexOf("Refund reason")], "CUSTOMER_SUPPORT");
        assert.equal(refund[header.indexOf("Refunds transaction")], "RC-D-1");
        assert.equal(refund[header.indexOf("Amount (gross)")], "", "a refund row has no gross amount");
    });

    it("says Unavailable for figures and dates the provider never gave, instead of leaving them blank or zero", async () => {
        const user = await h.createUser({ email: "unknown@example.com", name: "Unknown Details" });
        await h.database.exec(
            `INSERT INTO store_entitlements (platform, store, original_transaction_id, product_id, entitlement_id, expires_at, is_active, owner_user_id, status)
             VALUES ('ios', 'app_store', 'LEGACY-2', 'healthage_pro_annual', 'pro', now() + interval '20 days', true, '${user.id}', 'active')`
        );
        const rows = parseCsv((await get("/subscriptions/export")).body).filter((row) => row.length > 1);
        const header = rows[0]!;
        const row = rows[1]!;
        assert.equal(row[header.indexOf("Purchase date")], "Unavailable");
        assert.equal(row[header.indexOf("Price")], "Unavailable");
        assert.equal(row[header.indexOf("Currency")], "Unavailable");

        await rcPurchase(h, { user: await h.createUser({ email: "noprice@example.com" }), transactionId: "RC-NP" });
        const tx = parseCsv((await get("/transactions/export")).body).filter((r) => r.length > 1);
        assert.equal(tx[1]![tx[0]!.indexOf("Amount (gross)")], "Unavailable");
        assert.equal(tx[1]![tx[0]!.indexOf("Provider-reported proceeds (USD)")], "Unavailable");
    });

    it("cannot be used to inject a spreadsheet formula, and quotes awkward names correctly", async () => {
        const evil = await h.createUser({ name: '=HYPERLINK("http://evil.example","click")', email: "evil@example.com" });
        const comma = await h.createUser({ name: 'Smith, "Bob" +1', email: "comma@example.com" });
        await rcPurchase(h, { user: evil, transactionId: "RC-EVIL", price: 49.99, currency: "USD" });
        await rcPurchase(h, { user: comma, transactionId: "RC-COMMA", price: 49.99, currency: "USD" });

        const csv = (await get("/subscriptions/export")).body;
        const rows = parseCsv(csv).filter((row) => row.length > 1);
        const header = rows[0]!;
        const evilRow = rows.find((row) => row[header.indexOf("User email")] === "evil@example.com")!;
        assert.equal(evilRow[header.indexOf("User name")], `'=HYPERLINK("http://evil.example","click")`, "neutralised with a leading quote");
        const commaRow = rows.find((row) => row[header.indexOf("User email")] === "comma@example.com")!;
        assert.equal(commaRow[header.indexOf("User name")], 'Smith, "Bob" +1', "commas and quotes survive a round trip");
        for (const row of rows) {
            for (const cell of row) assert.doesNotMatch(cell, /^[=+@\t\r]/, `a cell starts like a formula: ${cell}`);
        }
        // Amounts are numbers, not text to be neutralised.
        assert.equal(evilRow[header.indexOf("Price")], "49.99");
    });

    it("applies the same filters as the screen: what you filtered is what you download", async () => {
        await seedDataset();
        const screen = (await listAll("status=cancelled&provider=revenuecat")).total;
        const file = parseCsv((await get("/subscriptions/export?status=cancelled&provider=revenuecat")).body).filter((row) => row.length > 1);
        assert.equal(file.length - 1, screen);
        assert.equal(screen, 1);
        assert.equal((await get("/subscriptions/export?status=nonsense")).statusCode, 400);
    });

    it("is audited before any data leaves, with who exported what and how many rows", async () => {
        await seedDataset();
        const before = await h.database.rows(`SELECT * FROM audit_logs WHERE action = 'billing.export_downloaded'`);
        assert.equal(before.length, 0);
        await get("/subscriptions/export?provider=stripe");
        await get("/transactions/export");
        const audit = await h.database.rows<Record<string, any>>(`SELECT * FROM audit_logs WHERE action = 'billing.export_downloaded' ORDER BY created_at`);
        assert.equal(audit.length, 2);
        assert.equal(audit[0]!.actor_user_id, admin.id);
        assert.equal(audit[0]!.actor_email, admin.email);
        assert.equal(audit[0]!.metadata.kind, "subscriptions");
        assert.equal(audit[0]!.metadata.rows, 3);
        assert.deepEqual(audit[0]!.metadata.filters, { provider: "stripe", sandbox: "include" });
        assert.equal(audit[1]!.metadata.kind, "transactions");
        assert.equal(audit[1]!.metadata.rows, 9);
    });

    it("does not hand over the file if the export could not be audited", async () => {
        await seedDataset();
        await h.database.exec(`
            CREATE FUNCTION fail_audit_insert() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'audit unavailable'; END; $$ LANGUAGE plpgsql;
            CREATE TRIGGER fail_audit BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION fail_audit_insert();`);
        try {
            const response = await get("/subscriptions/export");
            assert.equal(response.statusCode, 500);
            assert.ok(!response.body.includes("alice@example.com"), "no customer data was returned");
        } finally {
            await h.database.exec(`DROP TRIGGER fail_audit ON audit_logs; DROP FUNCTION fail_audit_insert();`);
        }
    });
});
