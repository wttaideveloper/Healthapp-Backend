import "../stripe/stripe.test-env";
import "../shopify/shopify.test-env";

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { RevenueCatUnavailableError, type RevenueCatVerifier } from "../revenuecat/revenuecat.api";
import { createBackfillRun, executeBackfill } from "../revenuecat/revenuecat.backfill";
import {
    createBillingHarness,
    DAY,
    RC_SECRET_KEY,
    rcSubscriberResponse,
    rcWebhookBody,
    type BillingHarness,
} from "../revenuecat/revenuecat.test-env";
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
const get = (path: string) => h.request("GET", `${BASE}${path}`, admin);

type Run = {
    id: string;
    status: string;
    scope: string;
    customersFetched: number;
    subscriptionsApplied: number;
    transactionsRecorded: number;
    unmatchedRecorded: number;
    errorCount: number;
    lastError: string | null;
    usersConsidered: number;
};

/** The administrator starts a backfill; the background run finishes; the run is read back. */
async function backfill(body: Record<string, unknown> = { scope: "known_users" }): Promise<Run> {
    const started = await h.request("POST", `${BASE}/revenuecat/backfill`, admin, body);
    assert.equal(started.statusCode, 202, started.body);
    await h.settleBackground();
    const status = (await get("/revenuecat/backfill")).json();
    assert.equal(status.running, null, "no run is left running");
    return status.latest as Run;
}

const txRows = () => h.database.rows<Record<string, any>>(`SELECT * FROM billing_transactions ORDER BY dedupe_key`);
const unmatchedRows = () => h.database.rows<Record<string, any>>(`SELECT * FROM rc_unmatched_customers ORDER BY rc_app_user_id`);
const ledger = () => h.database.rows<Record<string, any>>(`SELECT * FROM store_entitlements ORDER BY original_transaction_id`);

/** A verifier whose answer is decided per customer, for failures that only hit some of them. */
function scriptedVerifier(handler: (appUserId: string, attempt: number) => Promise<ReturnType<typeof rcSubscriberResponse> | "empty">): RevenueCatVerifier & { calls: string[] } {
    const attempts = new Map<string, number>();
    const calls: string[] = [];
    return {
        calls,
        isConfigured: () => true,
        async verifyCustomer(appUserId: string) {
            calls.push(appUserId);
            const attempt = (attempts.get(appUserId) ?? 0) + 1;
            attempts.set(appUserId, attempt);
            const answer = await handler(appUserId, attempt);
            // Reuse the real normalisation through the fake: build it the same way the harness does.
            h.rc.answer(appUserId, answer === "empty" ? rcSubscriberResponse({ noEntitlement: true }) : answer);
            return h.rc.verifier.verifyCustomer(appUserId);
        },
    };
}

describe("the same transaction is never counted twice", () => {
    it("a webhook delivered again (same event id) changes nothing", async () => {
        const user = await h.createUser();
        const body = rcWebhookBody({ appUserId: user.id, transactionId: "RC-DUP", originalTransactionId: "RC-DUP", extra: { price: 49.99, price_in_purchased_currency: 49.99, currency: "USD" } });
        for (let i = 0; i < 3; i += 1) assert.equal((await h.webhook(body)).statusCode, 200);
        assert.equal((await txRows()).length, 1);
        assert.equal((await get("/summary")).json().purchases.recorded, 1);
    });

    it("the same payment reported under a different event id still lands on one row", async () => {
        const user = await h.createUser();
        for (let i = 0; i < 2; i += 1) {
            await rcPurchase(h, { user, transactionId: "RC-SAME", price: 49.99, currency: "USD", eventAt: Date.now() - HOUR });
        }
        assert.equal((await txRows()).length, 1);
        assert.equal((await get("/summary")).json().revenue.byCurrency[0].gross, "49.99", "revenue counted once");
    });

    it("a webhook and the customer's own sync agree on one row, and the sync never erases the money", async () => {
        const user = await h.createUser();
        await rcPurchase(h, { user, transactionId: "RC-BOTH", price: 49.99, currency: "USD", takehome: 0.7, eventAt: Date.now() - 2 * DAY });
        h.rc.answer(user.id, rcSubscriberResponse({ storeTransactionId: "RC-BOTH" }));
        assert.equal((await h.sync(user, { action: "status_check" })).statusCode, 200);

        const rows = await txRows();
        assert.equal(rows.length, 1);
        assert.equal(rows[0]!.amount, "49.9900", "the amount the webhook reported is still there");
        assert.equal(rows[0]!.currency, "USD");
        assert.equal(rows[0]!.proceeds_usd, "34.9930");
        assert.equal(rows[0]!.source, "webhook", "the more exact source is kept");
    });

    it("the sync first, the webhook later: one row, and the webhook fills the money in", async () => {
        const user = await h.createUser();
        h.rc.answer(user.id, rcSubscriberResponse({ storeTransactionId: "RC-FIRST" }));
        await h.sync(user, { action: "purchase" });
        let rows = await txRows();
        assert.equal(rows.length, 1);
        assert.equal(rows[0]!.amount, null, "the API gives dates, not prices");
        assert.equal(rows[0]!.source, "api_sync");

        const eventAt = Date.now() - HOUR;
        await rcPurchase(h, { user, transactionId: "RC-FIRST", originalTransactionId: "RC-FIRST", price: 49.99, currency: "USD", eventAt });
        rows = await txRows();
        assert.equal(rows.length, 1, "still one transaction");
        assert.equal(rows[0]!.amount, "49.9900");
        assert.equal(rows[0]!.source, "webhook");
        assert.equal(new Date(rows[0]!.occurred_at).getTime(), eventAt - 1000, "the webhook's exact time replaces the API's");
    });

    it("a backfill after the webhook adds nothing", async () => {
        const user = await h.createUser();
        await rcPurchase(h, { user, transactionId: "RC-BF", price: 49.99, currency: "USD", eventAt: Date.now() - 3 * DAY });
        h.rc.answer(user.id, rcSubscriberResponse({ storeTransactionId: "RC-BF" }));
        await backfill();
        const rows = await txRows();
        assert.equal(rows.length, 1);
        assert.equal(rows[0]!.amount, "49.9900");
    });

    it("a Stripe invoice replayed under a new event id is one payment", async () => {
        const user = await h.createUser({ email: "stripe-dup@example.com" });
        const { customerId } = await stripeSubscribe(h, user, { subscriptionId: "sub_dup", invoiceId: "in_dup" });
        for (let i = 0; i < 2; i += 1) {
            const response = await sendStripe(h, { type: "invoice.paid", object: stripeInvoice({ id: "in_dup", subscriptionId: "sub_dup", customerId, amountPaid: 4900 }) });
            assert.equal(response.statusCode, 200);
        }
        assert.equal((await txRows()).filter((row) => row.provider === "stripe").length, 1);
        assert.equal((await get("/summary")).json().purchases.recorded, 1);
    });

    it("a refund that arrives before its payment still ends up marking that payment refunded", async () => {
        const user = await h.createUser();
        const now = Date.now();
        // The refund is processed first (RevenueCat delivered out of order)...
        await rcEvent(h, { type: "CANCELLATION", cancelReason: "CUSTOMER_SUPPORT", appUserId: user.id, transactionId: "RC-OOO", originalTransactionId: "RC-OOO", eventTimestampMs: now - HOUR, extra: { price: -49.99, price_in_purchased_currency: -49.99, currency: "USD" } });
        assert.deepEqual((await txRows()).map((row) => row.kind), ["refund"]);
        // ...then the original purchase.
        await rcPurchase(h, { user, transactionId: "RC-OOO", price: 49.99, currency: "USD", eventAt: now - 5 * HOUR });
        const rows = await txRows();
        assert.equal(rows.length, 2);
        assert.equal(rows.find((row) => row.kind === "initial_purchase")!.status, "refunded");
        const summary = (await get("/summary")).json();
        assert.equal(summary.revenue.byCurrency[0].gross, "49.99");
        assert.equal(summary.revenue.byCurrency[0].refunded, "49.99");
        assert.equal(summary.revenue.byCurrency[0].net, "0");
    });

    it("a webhook that fails halfway leaves no transaction behind, and its retry records exactly one", async () => {
        const user = await h.createUser();
        await h.database.exec(`
            CREATE FUNCTION fail_tx_insert() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'simulated failure'; END; $$ LANGUAGE plpgsql;
            CREATE TRIGGER fail_tx BEFORE INSERT ON billing_transactions FOR EACH ROW EXECUTE FUNCTION fail_tx_insert();`);
        const body = rcWebhookBody({ appUserId: user.id, transactionId: "RC-RETRY", originalTransactionId: "RC-RETRY", extra: { price: 49.99, price_in_purchased_currency: 49.99, currency: "USD" } });
        assert.equal((await h.webhook(body)).statusCode, 500);
        assert.deepEqual(await txRows(), []);
        assert.deepEqual(await ledger(), [], "the purchase state rolled back with it");
        assert.deepEqual(await h.billingEvents("revenuecat"), [], "the event is not marked handled, so RevenueCat retries");

        await h.database.exec(`DROP TRIGGER fail_tx ON billing_transactions; DROP FUNCTION fail_tx_insert();`);
        assert.equal((await h.webhook(body)).statusCode, 200);
        assert.equal((await txRows()).length, 1);
    });
});

describe("historical backfill (administrator-triggered)", () => {
    it("starts in the background, reports its progress, and is audited from start to finish", async () => {
        const user = await h.createUser();
        await rcPurchase(h, { user, transactionId: "RC-HIST", price: 49.99, currency: "USD", eventAt: Date.now() - 5 * DAY });
        h.rc.answer(user.id, rcSubscriberResponse({ storeTransactionId: "RC-HIST" }));

        const started = await h.request("POST", `${BASE}/revenuecat/backfill`, admin, { scope: "known_users" });
        assert.equal(started.statusCode, 202);
        const run = started.json().run;
        assert.equal(run.status, "running", "the request returns before the work is done");
        assert.equal(run.scope, "known_users");
        assert.equal(run.triggeredByEmail, admin.email);

        await h.settleBackground();
        const status = (await get("/revenuecat/backfill")).json();
        assert.equal(status.configured, true);
        assert.equal(status.latest.status, "completed");
        assert.equal(status.latest.usersConsidered, 1);
        assert.equal(status.latest.customersFetched, 1);
        assert.ok(status.latest.finishedAt);
        assert.equal(status.lastSuccessful.id, run.id);
        assert.equal(status.lastSuccessfulAt, status.latest.finishedAt, "the last sync time");

        const audit = await h.database.rows<Record<string, any>>(`SELECT * FROM audit_logs WHERE action LIKE 'billing.backfill%' ORDER BY created_at`);
        assert.deepEqual(audit.map((row) => row.action), ["billing.backfill_started", "billing.backfill_completed"]);
        assert.equal(audit[0]!.actor_user_id, admin.id);
        assert.equal(audit[1]!.result, "success");
        assert.equal(audit[1]!.metadata.customersFetched, 1);
        assert.equal(audit[1]!.metadata.scope, "known_users");
    });

    it("matches RevenueCat customers to HealthAge accounts by the App User ID, and only asks about accounts it already has a reason to ask about", async () => {
        const known = await h.createUser({ name: "Known Customer" });
        const footprintless = await h.createUser({ name: "Never Bought" });
        await rcPurchase(h, { user: known, transactionId: "RC-KNOWN", price: 49.99, currency: "USD", eventAt: Date.now() - 4 * DAY });
        h.rc.answer(known.id, rcSubscriberResponse({ storeTransactionId: "RC-KNOWN" }));

        const run = await backfill();
        assert.deepEqual(h.rc.calls, [known.id], "known_users reads only accounts with a RevenueCat footprint, creating nothing for the others");
        assert.equal(run.usersConsidered, 1);
        assert.ok(!h.rc.calls.includes(footprintless.id));
    });

    it("reading every account needs an explicit confirmation, because RevenueCat creates an empty customer for each unseen one", async () => {
        const one = await h.createUser();
        const two = await h.createUser();
        const refused = await h.request("POST", `${BASE}/revenuecat/backfill`, admin, { scope: "all_users" });
        assert.equal(refused.statusCode, 400);
        assert.deepEqual(await h.database.rows(`SELECT * FROM rc_backfill_runs`), [], "nothing started");
        assert.deepEqual(h.rc.calls, []);

        const run = await backfill({ scope: "all_users", confirmAllUsers: true });
        assert.equal(run.scope, "all_users");
        assert.deepEqual([...h.rc.calls].sort(), [admin.id, one.id, two.id].sort());
    });

    it("is idempotent: running it again changes nothing that is already there", async () => {
        const alice = await h.createUser();
        const bob = await h.createUser();
        await rcPurchase(h, { user: alice, transactionId: "RC-I-A", price: 49.99, currency: "USD", eventAt: Date.now() - 6 * DAY });
        await rcPurchase(h, { user: bob, transactionId: "RC-I-B", price: 45, currency: "EUR", priceUsd: 49, eventAt: Date.now() - 7 * DAY });
        await rcPurchase(h, { user: "$RCAnonymousID:idem", transactionId: "RC-I-ANON", price: 49.99, currency: "USD" });
        h.rc.answer(alice.id, rcSubscriberResponse({ storeTransactionId: "RC-I-A" }));
        h.rc.answer(bob.id, rcSubscriberResponse({ storeTransactionId: "RC-I-B" }));

        const first = await backfill();
        const snapshot = async () => ({
            tx: (await txRows()).map((row) => [row.dedupe_key, row.amount, row.currency, row.status, row.source, row.user_id]),
            ledger: (await ledger()).map((row) => [row.original_transaction_id, row.status, row.owner_user_id, row.purchased_at?.toISOString?.() ?? null]),
            unmatched: (await unmatchedRows()).map((row) => [row.rc_app_user_id, row.reason, row.events_count, row.status]),
        });
        const afterFirst = await snapshot();

        const second = await backfill();
        const third = await backfill();
        assert.deepEqual(await snapshot(), afterFirst, "identical data after the second and third run");
        for (const run of [first, second, third]) {
            assert.equal(run.status, "completed");
            assert.equal(run.errorCount, 0);
        }
        assert.equal(second.unmatchedRecorded, 0, "nothing new to review the second time");
        assert.equal(third.unmatchedRecorded, 0);
        assert.equal((await h.database.rows(`SELECT * FROM rc_backfill_runs`)).length, 3, "each run is its own record");
    });

    it("fills what the API knows (first purchase date, cancellation) without touching money the webhook reported", async () => {
        const user = await h.createUser();
        await rcPurchase(h, { user, transactionId: "RC-FILL", price: 49.99, currency: "USD", takehome: 0.7, eventAt: Date.now() - 20 * DAY });
        h.rc.answer(user.id, rcSubscriberResponse({ storeTransactionId: "RC-FILL", unsubscribed: true, expiresInMs: 100 * DAY }));
        await backfill();

        const [row] = await ledger();
        assert.equal(row!.status, "cancelled", "the API says auto-renew was turned off");
        assert.ok(row!.cancelled_at, "and when");
        assert.ok(row!.purchased_at, "the first purchase date the API reported");
        const [tx] = await txRows();
        assert.equal(tx!.amount, "49.9900");
        assert.equal(tx!.proceeds_usd, "34.9930");
    });

    it("never overwrites newer webhook data with an older API read", async () => {
        const user = await h.createUser();
        const now = Date.now();
        await rcPurchase(h, { user, transactionId: "RC-STALE", price: 49.99, currency: "USD", eventAt: now - 10 * DAY });
        // A webhook, newer than the API read below, says the subscription ended.
        await rcEvent(h, { type: "EXPIRATION", appUserId: user.id, transactionId: "RC-STALE", originalTransactionId: "RC-STALE", eventTimestampMs: now - HOUR, expirationMs: now - HOUR });
        assert.equal((await ledger())[0]!.status, "expired");

        // The API read is stamped with an earlier RevenueCat time and still claims the subscription is live.
        h.rc.answer(user.id, rcSubscriberResponse({ storeTransactionId: "RC-STALE", requestDateMs: now - 2 * DAY, expiresInMs: 200 * DAY }));
        const run = await backfill();

        const [row] = await ledger();
        assert.equal(row!.status, "expired", "the newer webhook state stands");
        assert.equal(row!.is_active, false);
        assert.equal((await h.me(user)).hasAccess, false);
        assert.equal(run.subscriptionsApplied, 0, "nothing was applied over the newer state");
        assert.equal((await txRows()).length, 1, "the payment is still on record once");
    });

    it("leaves a purchase owned by another account alone", async () => {
        const owner = await h.createUser();
        const other = await h.createUser();
        await rcPurchase(h, { user: owner, transactionId: "RC-OWNED", price: 49.99, currency: "USD", eventAt: Date.now() - 5 * DAY });
        await rcPurchase(h, { user: other, transactionId: "RC-OTHER", price: 49.99, currency: "USD", eventAt: Date.now() - 5 * DAY });
        // RevenueCat reports the OWNER's purchase under the other customer too (a shared store account).
        h.rc.answer(owner.id, rcSubscriberResponse({ storeTransactionId: "RC-OWNED" }));
        h.rc.answer(other.id, rcSubscriberResponse({ storeTransactionId: "RC-OWNED" }));
        await backfill();
        const row = (await ledger()).find((entry) => entry.original_transaction_id === "RC-OWNED")!;
        assert.equal(row.owner_user_id, owner.id, "never reassigned");
    });

    it("refuses to start twice at once, and a run that stopped reporting does not block a new one", async () => {
        await h.database.exec(`INSERT INTO rc_backfill_runs (status, scope, heartbeat_at) VALUES ('running', 'known_users', now())`);
        const blocked = await h.request("POST", `${BASE}/revenuecat/backfill`, admin, { scope: "known_users" });
        assert.equal(blocked.statusCode, 409);
        assert.equal(blocked.json().error.details.runId.length, 36);
        assert.equal((await h.database.rows(`SELECT * FROM rc_backfill_runs`)).length, 1, "no second run was created");
        assert.deepEqual(await h.database.rows(`SELECT * FROM audit_logs WHERE action = 'billing.backfill_started'`), [], "and nothing was audited as started");

        await h.database.exec(`UPDATE rc_backfill_runs SET heartbeat_at = now() - interval '2 hours'`);
        const allowed = await backfill();
        assert.equal(allowed.status, "completed");
        const runs = await h.database.rows<Record<string, any>>(`SELECT status, last_error FROM rc_backfill_runs ORDER BY started_at`);
        assert.equal(runs[0]!.status, "failed", "the abandoned run is closed");
        assert.match(runs[0]!.last_error, /Abandoned/);
    });

    it("the database itself allows only one running backfill", async () => {
        await h.database.exec(`INSERT INTO rc_backfill_runs (status, scope) VALUES ('running', 'known_users')`);
        await assert.rejects(h.database.exec(`INSERT INTO rc_backfill_runs (status, scope) VALUES ('running', 'all_users')`));
        await h.database.exec(`INSERT INTO rc_backfill_runs (status, scope) VALUES ('completed', 'all_users')`);
    });

    it("cannot start where RevenueCat verification is not configured, and records nothing", async () => {
        h.rc.setConfigured(false);
        const response = await h.request("POST", `${BASE}/revenuecat/backfill`, admin, { scope: "known_users" });
        assert.equal(response.statusCode, 503);
        assert.equal(response.json().error.code, "REVENUECAT_NOT_CONFIGURED");
        assert.deepEqual(await h.database.rows(`SELECT * FROM rc_backfill_runs`), []);
        assert.deepEqual(await h.database.rows(`SELECT * FROM audit_logs WHERE action LIKE 'billing.%'`), []);
        assert.equal((await get("/revenuecat/backfill")).json().configured, false);
    });

    it("a backfill that cannot be audited does not start", async () => {
        await h.database.exec(`
            CREATE FUNCTION fail_audit_insert() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'audit unavailable'; END; $$ LANGUAGE plpgsql;
            CREATE TRIGGER fail_audit BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION fail_audit_insert();`);
        try {
            const response = await h.request("POST", `${BASE}/revenuecat/backfill`, admin, { scope: "known_users" });
            assert.equal(response.statusCode, 500);
            assert.deepEqual(await h.database.rows(`SELECT * FROM rc_backfill_runs`), [], "the run row rolled back with the failed audit");
        } finally {
            await h.database.exec(`DROP TRIGGER fail_audit ON audit_logs; DROP FUNCTION fail_audit_insert();`);
        }
    });
});

describe("unmatched RevenueCat customers", () => {
    it("a purchase made signed out is kept for review, never assigned, and counted per sighting", async () => {
        const anon = "$RCAnonymousID:00000000000000000000000000000abc";
        await rcPurchase(h, { user: anon, transactionId: "RC-ANON-1", price: 49.99, currency: "USD" });
        let rows = await unmatchedRows();
        assert.equal(rows.length, 1);
        assert.equal(rows[0]!.rc_app_user_id, anon);
        assert.equal(rows[0]!.reason, "anonymous_id");
        assert.equal(rows[0]!.status, "open");
        assert.equal(rows[0]!.source, "webhook");
        assert.equal(rows[0]!.events_count, 1);
        assert.equal((await ledger())[0]!.owner_user_id, null);

        await rcPurchase(h, { user: anon, type: "RENEWAL", transactionId: "RC-ANON-2", originalTransactionId: "RC-ANON-1", price: 49.99, currency: "USD" });
        rows = await unmatchedRows();
        assert.equal(rows.length, 1, "still one customer");
        assert.equal(rows[0]!.events_count, 2);
        assert.equal((await txRows()).length, 2, "and both payments are on the transaction history, with no user");
        assert.ok((await txRows()).every((row) => row.user_id === null));
    });

    it("an id that looks like an account but is not one is recorded as such", async () => {
        const ghost = "6f1c1a52-5f07-4d62-8c53-0d3b3a0e7e11";
        await rcPurchase(h, { user: ghost, transactionId: "RC-GHOST", price: 49.99, currency: "USD" });
        const [row] = await unmatchedRows();
        assert.equal(row!.rc_app_user_id, ghost);
        assert.equal(row!.reason, "unknown_account");
    });

    it("the backfill adds customers that are already in our records without an account, once, and does not assume it can match them", async () => {
        // Records from before this feature existed: an unowned purchase and an orphaned event.
        await h.database.exec(`
            INSERT INTO store_entitlements (platform, store, original_transaction_id, product_id, entitlement_id, expires_at, is_active, owner_user_id, status, rc_app_user_id)
            VALUES ('ios', 'app_store', 'OLD-ORPHAN', 'healthage_pro_annual', 'pro', now() + interval '30 days', true, NULL, 'active', '$RCAnonymousID:old1');
            INSERT INTO billing_events (provider, event_id, event_type, payload_json, status)
            VALUES ('revenuecat', 'evt-old', 'INITIAL_PURCHASE', '{"app_user_id": "$RCAnonymousID:old2"}', 'orphaned');`);
        const first = await backfill();
        assert.equal(first.unmatchedRecorded, 2);
        assert.deepEqual((await unmatchedRows()).map((row) => row.rc_app_user_id), ["$RCAnonymousID:old1", "$RCAnonymousID:old2"]);
        assert.ok((await unmatchedRows()).every((row) => row.source === "backfill" && row.status === "open"));
        assert.equal((await ledger())[0]!.owner_user_id, null, "no guess was made");

        const second = await backfill();
        assert.equal(second.unmatchedRecorded, 0);
        assert.equal((await unmatchedRows()).length, 2);
        assert.ok((await unmatchedRows()).every((row) => row.events_count === 1), "re-running does not inflate the counts");
    });

    it("a purchase of anonymous origin found under an account is recorded without an owner and put on the list, not attached", async () => {
        const user = await h.createUser({ name: "Merged Customer" });
        // Known to RevenueCat from a signed-out purchase merged into the account when they signed in.
        await rcPurchase(h, { user: "$RCAnonymousID:merged", transactionId: "RC-MERGED", price: 49.99, currency: "USD" });
        await h.database.exec(`INSERT INTO billing_events (provider, event_id, event_type, payload_json, status, user_id) VALUES ('revenuecat', 'evt-x', 'INITIAL_PURCHASE', '{}', 'processed', '${user.id}')`);
        h.rc.answer(user.id, rcSubscriberResponse({ storeTransactionId: "RC-MERGED" }), { originalAppUserId: "$RCAnonymousID:merged" });

        await backfill();
        const [row] = await ledger();
        assert.equal(row!.owner_user_id, null, "not assigned to whoever happens to be signed in");
        assert.equal((await h.me(user)).hasAccess, false);
        const rows = await unmatchedRows();
        assert.deepEqual(rows.map((entry) => [entry.rc_app_user_id, entry.reason]).sort(), [
            ["$RCAnonymousID:merged", "anonymous_id"],
            [user.id, "anonymous_origin"],
        ].sort());
    });

    it("moves to 'matched' on its own once the customer restores the purchase from their account, and is never deleted", async () => {
        const user = await h.createUser();
        await rcPurchase(h, { user: "$RCAnonymousID:later", transactionId: "RC-LATER", price: 49.99, currency: "USD" });
        await backfill();
        assert.equal((await unmatchedRows())[0]!.status, "open");

        // The customer signs in and taps Restore Purchases.
        h.rc.answer(user.id, rcSubscriberResponse({ storeTransactionId: "RC-LATER" }), { originalAppUserId: "$RCAnonymousID:later" });
        assert.equal((await h.sync(user, { action: "restore" })).statusCode, 200);
        await backfill();
        const [row] = await unmatchedRows();
        assert.equal(row!.status, "matched");
        assert.equal(row!.resolved_user_id, user.id);
    });

    it("an administrator can mark one reviewed or ignored with a note, audited, and cannot reassign a purchase this way", async () => {
        await rcPurchase(h, { user: "$RCAnonymousID:review", transactionId: "RC-REV-1", price: 49.99, currency: "USD" });
        const [row] = await unmatchedRows();
        const patch = await h.request("PATCH", `${BASE}/revenuecat/unmatched/${row!.id}`, admin, { status: "reviewed", note: "Asked support to contact the customer" });
        assert.equal(patch.statusCode, 200);
        const [after] = await unmatchedRows();
        assert.equal(after!.status, "reviewed");
        assert.equal(after!.review_note, "Asked support to contact the customer");
        assert.equal(after!.reviewed_by_user_id, admin.id);
        assert.ok(after!.reviewed_at);
        assert.equal((await ledger())[0]!.owner_user_id, null, "the purchase is still unowned");

        const audit = await h.database.rows<Record<string, any>>(`SELECT * FROM audit_logs WHERE action = 'billing.unmatched_reviewed'`);
        assert.equal(audit.length, 1);
        assert.equal(audit[0]!.metadata.status, "reviewed");
        assert.ok(!JSON.stringify(audit[0]!.metadata).includes("Asked support"), "the note itself is not copied into the audit trail");

        const listed = (await get("/revenuecat/unmatched?status=reviewed")).json();
        assert.equal(listed.total, 1);
        assert.equal(listed.items[0].rcAppUserId, "$RCAnonymousID:review");
        assert.equal((await get("/revenuecat/unmatched?status=open")).json().total, 0);

        assert.equal((await h.request("PATCH", `${BASE}/revenuecat/unmatched/${row!.id}`, admin, { status: "matched" })).statusCode, 400, "matched is not something an admin can claim by hand");
        assert.equal((await h.request("PATCH", `${BASE}/revenuecat/unmatched/00000000-0000-4000-8000-000000000001`, admin, { status: "ignored" })).statusCode, 404);
    });

    it("a matched customer cannot be re-labelled by hand", async () => {
        await h.database.exec(`INSERT INTO rc_unmatched_customers (rc_app_user_id, reason, status, source) VALUES ('$RCAnonymousID:done', 'anonymous_id', 'matched', 'webhook')`);
        const [row] = await unmatchedRows();
        assert.equal((await h.request("PATCH", `${BASE}/revenuecat/unmatched/${row!.id}`, admin, { status: "ignored" })).statusCode, 404);
        assert.equal((await unmatchedRows())[0]!.status, "matched");
    });
});

describe("when RevenueCat cannot be read", () => {
    it("a rejected API key stops the run at once, says so plainly, and never reveals the key", async () => {
        const user = await h.createUser();
        await rcPurchase(h, { user, transactionId: "RC-AUTH", price: 49.99, currency: "USD" });
        h.rc.failWith("unauthorized");

        const run = await backfill();
        assert.equal(run.status, "failed");
        assert.match(run.lastError ?? "", /rejected the API key/);
        assert.equal(run.customersFetched, 0);
        assert.ok(!JSON.stringify(run).includes(RC_SECRET_KEY));
        assert.ok(!h.logs().includes(RC_SECRET_KEY), "not in the server log either");

        const audit = await h.database.rows<Record<string, any>>(`SELECT result FROM audit_logs WHERE action = 'billing.backfill_completed'`);
        assert.equal(audit[0]!.result, "failure", "a failed backfill is not logged as a success");
        assert.equal((await ledger())[0]!.status, "active", "nothing was changed or revoked because RevenueCat could not be asked");
        assert.equal((await h.me(user)).hasAccess, true);
    });

    it("a RevenueCat outage for some customers gives a partial run: the others are done, the rest are counted", async () => {
        const good = await h.createUser();
        const bad = await h.createUser();
        await rcPurchase(h, { user: good, transactionId: "RC-GOOD", price: 49.99, currency: "USD", eventAt: Date.now() - 3 * DAY });
        await rcPurchase(h, { user: bad, transactionId: "RC-BAD", price: 49.99, currency: "USD", eventAt: Date.now() - 3 * DAY });

        const verifier = scriptedVerifier(async (id) => {
            if (id === bad.id) throw new RevenueCatUnavailableError("server_error", true);
            return rcSubscriberResponse({ storeTransactionId: "RC-GOOD" });
        });
        const created = await createBackfillRun(h.database.db, { scope: "known_users", actor: null });
        assert.ok(created.created);
        const run = await executeBackfill({ db: h.database.db, log: h.app.log, verifier, sleep: async () => undefined }, created.run.id, "known_users");

        assert.equal(run.status, "partial");
        assert.equal(run.customersFetched, 1);
        assert.equal(run.errorCount, 1);
        assert.match(run.lastError ?? "", /could not be read for some customers \(server_error\)/);
        assert.equal((await txRows()).length, 2, "nothing already recorded was lost");
    });

    it("a rate limit is waited out with growing pauses and then succeeds; a permanent one is counted and the run goes on", async () => {
        const patient = await h.createUser();
        const stuck = await h.createUser();
        await rcPurchase(h, { user: patient, transactionId: "RC-PAT", price: 49.99, currency: "USD" });
        await rcPurchase(h, { user: stuck, transactionId: "RC-STUCK", price: 49.99, currency: "USD" });

        const sleeps: number[] = [];
        const verifier = scriptedVerifier(async (id, attempt) => {
            if (id === patient.id && attempt <= 2) throw new RevenueCatUnavailableError("rate_limited", true);
            if (id === stuck.id) throw new RevenueCatUnavailableError("rate_limited", true);
            return rcSubscriberResponse({ storeTransactionId: "RC-PAT" });
        });
        const created = await createBackfillRun(h.database.db, { scope: "known_users", actor: null });
        assert.ok(created.created);
        const run = await executeBackfill(
            { db: h.database.db, log: h.app.log, verifier, concurrency: 1, sleep: async (ms) => void sleeps.push(ms), maxRateLimitRetries: 3 },
            created.run.id,
            "known_users"
        );

        assert.equal(run.status, "partial");
        assert.equal(run.customersFetched, 1, "the patient customer got through");
        assert.equal(run.errorCount, 1, "the stuck one is counted");
        assert.deepEqual(sleeps.slice(0, 2), [1000, 2000], "backing off");
        assert.equal(verifier.calls.filter((id) => id === patient.id).length, 3, "two refusals, then success");
        assert.equal(verifier.calls.filter((id) => id === stuck.id).length, 4, "gave up after the retry limit");
    });

    it("an unexpected failure on one customer is contained: the rest are processed and the run reports it", async () => {
        const fine = await h.createUser();
        const broken = await h.createUser();
        await rcPurchase(h, { user: fine, transactionId: "RC-FINE", price: 49.99, currency: "USD" });
        await rcPurchase(h, { user: broken, transactionId: "RC-BROKEN", price: 49.99, currency: "USD" });
        const verifier = scriptedVerifier(async (id) => {
            if (id === broken.id) throw new Error("something nobody planned for");
            return rcSubscriberResponse({ storeTransactionId: "RC-FINE" });
        });
        const created = await createBackfillRun(h.database.db, { scope: "known_users", actor: null });
        assert.ok(created.created);
        const run = await executeBackfill({ db: h.database.db, log: h.app.log, verifier, concurrency: 1, sleep: async () => undefined }, created.run.id, "known_users");
        assert.equal(run.status, "partial");
        assert.equal(run.customersFetched, 1);
        assert.equal(run.errorCount, 1);
        assert.ok(!(run.lastError ?? "").includes("nobody planned"), "internal error text is not copied into the status");
    });

    it("a run where nothing could be read at all is a failure, not a success", async () => {
        const user = await h.createUser();
        await rcPurchase(h, { user, transactionId: "RC-NONE", price: 49.99, currency: "USD" });
        h.rc.failWith("timeout");
        const run = await backfill();
        assert.equal(run.status, "failed");
        assert.equal(run.errorCount, 1);
        assert.equal(run.customersFetched, 0);
    });

    it("the admin views keep working while RevenueCat is down: they read our records, not the provider", async () => {
        const user = await h.createUser({ name: "Still Visible" });
        await rcPurchase(h, { user, transactionId: "RC-VIS", price: 49.99, currency: "USD" });
        h.rc.failWith("server_error");
        assert.equal((await get("/subscriptions")).json().total, 1);
        assert.equal((await get("/transactions")).json().total, 1);
        assert.equal((await get("/summary")).statusCode, 200);
        assert.equal((await get("/revenuecat/backfill")).statusCode, 200);
        assert.deepEqual(h.rc.calls, [], "no call to RevenueCat was made to render them");
    });
});
