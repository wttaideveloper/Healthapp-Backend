import "../shopify/shopify.test-env";

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import {
    createBillingHarness,
    DAY,
    rcSubscriberResponse,
    rcWebhookBody,
    WEBHOOK_AUTH,
    type BillingHarness,
} from "./revenuecat.test-env";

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

const HOUR = 60 * 60 * 1000;

describe("RevenueCat webhook authorization", () => {
    it("rejects a request with no Authorization header, without touching the database", async () => {
        const response = await h.webhook(rcWebhookBody(), null);
        assert.equal(response.statusCode, 401);
        assert.deepEqual(await h.billingEvents(), []);
        assert.deepEqual(await h.ledger(), []);
    });

    it("rejects a wrong secret, a near-miss, a Bearer-prefixed copy and the empty string", async () => {
        for (const authorization of ["wrong", `${WEBHOOK_AUTH}x`, WEBHOOK_AUTH.slice(0, -1), `Bearer ${WEBHOOK_AUTH}`, ""]) {
            const response = await h.webhook(rcWebhookBody(), authorization);
            assert.equal(response.statusCode, 401, JSON.stringify(authorization));
        }
        assert.deepEqual(await h.ledger(), []);
        assert.deepEqual(await h.billingEvents(), []);
    });

    it("checks authorization BEFORE the body: an unauthenticated caller learns nothing about the payload format", async () => {
        const response = await h.webhook({ nonsense: true }, "wrong");
        assert.equal(response.statusCode, 401, "401, not a 400 that describes the schema");
        assert.ok(!response.body.toLowerCase().includes("event"));
    });

    it("fails closed while no secret is configured: nothing is accepted and the sender is told to retry", async () => {
        const unconfigured = await createBillingHarness({ webhookAuth: undefined });
        try {
            const response = await unconfigured.webhook(rcWebhookBody(), "anything");
            assert.equal(response.statusCode, 503);
            assert.equal(response.json().error.code, "REVENUECAT_WEBHOOK_NOT_CONFIGURED");
            assert.deepEqual(await unconfigured.ledger(), []);
        } finally {
            await unconfigured.close();
        }
    });

    it("rejects a malformed body once authorized, and stores nothing", async () => {
        for (const body of [{}, { event: {} }, { event: { id: "x", type: "RENEWAL" } }, { event: { id: "x", type: "RENEWAL", event_timestamp_ms: "soon" } }]) {
            const response = await h.webhook(body);
            assert.equal(response.statusCode, 400, JSON.stringify(body));
        }
        assert.deepEqual(await h.billingEvents(), []);
    });
});

describe("initial purchase", () => {
    it("creates the purchase for the HealthAge account RevenueCat names and grants access", async () => {
        const user = await h.createUser();
        const response = await h.webhook(rcWebhookBody({ appUserId: user.id, originalTransactionId: "W-1", transactionId: "W-1" }));
        assert.equal(response.statusCode, 200);
        assert.equal(response.json().result, "processed");

        const [row] = await h.ledger();
        assert.equal(row!.owner_user_id, user.id);
        assert.equal(row!.last_verified_source, "revenuecat_webhook");
        assert.equal(row!.status, "active");
        assert.equal(row!.is_sandbox, false);
        assert.equal((await h.me(user)).hasAccess, true);

        const [event] = await h.billingEvents("revenuecat");
        assert.equal(event!.status, "processed");
        assert.equal(event!.user_id, user.id);
    });

    it("a user id that is not an account becomes an unowned purchase, never somebody's access", async () => {
        const ghost = "6f1c1a52-5f07-4d62-8c53-0d3b3a0e7e11";
        const response = await h.webhook(rcWebhookBody({ appUserId: ghost, originalTransactionId: "W-GHOST", transactionId: "W-GHOST" }));
        assert.equal(response.json().result, "orphaned");
        assert.equal((await h.ledger())[0]!.owner_user_id, null);
    });

    it("an anonymous RevenueCat id is recorded as an unowned purchase, kept, and visible for recovery", async () => {
        const response = await h.webhook(
            rcWebhookBody({ appUserId: "$RCAnonymousID:abc123", originalTransactionId: "W-ANON", transactionId: "W-ANON" })
        );
        assert.equal(response.json().result, "orphaned");
        const [row] = await h.ledger();
        assert.equal(row!.owner_user_id, null);
        assert.equal(row!.rc_app_user_id, "$RCAnonymousID:abc123");
        assert.equal(row!.is_active, true);
    });

    it("a sandbox purchase is recorded as sandbox", async () => {
        const user = await h.createUser();
        await h.webhook(rcWebhookBody({ appUserId: user.id, environment: "SANDBOX", originalTransactionId: "W-SB", transactionId: "W-SB" }));
        assert.equal((await h.ledger())[0]!.is_sandbox, true);
    });
});

describe("duplicate and replayed deliveries", () => {
    it("a redelivered event is acknowledged and applied exactly once", async () => {
        const user = await h.createUser();
        const body = rcWebhookBody({ appUserId: user.id, originalTransactionId: "W-DUP", transactionId: "W-DUP" });

        const first = await h.webhook(body);
        const second = await h.webhook(body);
        const third = await h.webhook(body);

        assert.equal(first.json().result, "processed");
        assert.equal(second.json().result, "duplicate");
        assert.equal(third.json().result, "duplicate");
        assert.equal((await h.ledger()).length, 1);
        assert.equal((await h.billingEvents("revenuecat")).length, 1);
    });

    it("simultaneous deliveries of the same event are applied once", async () => {
        const user = await h.createUser();
        const body = rcWebhookBody({ appUserId: user.id, originalTransactionId: "W-PAR", transactionId: "W-PAR" });
        const responses = await Promise.all(Array.from({ length: 5 }, () => h.webhook(body)));
        assert.deepEqual(responses.map((response) => response.statusCode), [200, 200, 200, 200, 200]);
        assert.equal(responses.filter((response) => response.json().result === "processed").length, 1);
        assert.equal((await h.ledger()).length, 1);
    });

    it("an old event replayed after a refund cannot bring access back", async () => {
        const user = await h.createUser();
        const t0 = Date.now() - 3 * HOUR;
        const purchase = rcWebhookBody({ appUserId: user.id, originalTransactionId: "W-REPLAY", transactionId: "W-REPLAY", eventTimestampMs: t0 });
        await h.webhook(purchase);
        await h.webhook(
            rcWebhookBody({ appUserId: user.id, type: "CANCELLATION", cancelReason: "CUSTOMER_SUPPORT", originalTransactionId: "W-REPLAY", transactionId: "W-REPLAY", eventTimestampMs: t0 + HOUR })
        );
        assert.equal((await h.me(user)).hasAccess, false);

        // The very same purchase event is delivered again with a new delivery id (as a retry or a replay attack would).
        const replay = rcWebhookBody({ appUserId: user.id, originalTransactionId: "W-REPLAY", transactionId: "W-REPLAY", eventTimestampMs: t0 });
        const response = await h.webhook(replay);
        assert.equal(response.json().result, "stale");
        assert.equal((await h.me(user)).hasAccess, false);
    });
});

describe("events that arrive out of order", () => {
    it("an older RENEWAL delivered after the EXPIRATION does not reactivate the subscription", async () => {
        const user = await h.createUser();
        const now = Date.now();
        const ids = { originalTransactionId: "W-ORDER", transactionId: "W-ORDER" };
        await h.webhook(rcWebhookBody({ appUserId: user.id, ...ids, eventTimestampMs: now - 4 * HOUR }));
        // EXPIRATION (t = now-1h) arrives first...
        const expiration = await h.webhook(
            rcWebhookBody({ appUserId: user.id, type: "EXPIRATION", ...ids, eventTimestampMs: now - HOUR, expirationMs: now - HOUR })
        );
        assert.equal(expiration.json().result, "processed");
        assert.equal((await h.me(user)).hasAccess, false);

        // ...then a RENEWAL generated BEFORE it (t = now-2h) finally shows up.
        const late = await h.webhook(
            rcWebhookBody({ appUserId: user.id, type: "RENEWAL", ...ids, eventTimestampMs: now - 2 * HOUR, expirationMs: now + 30 * DAY })
        );
        assert.equal(late.json().result, "stale");
        assert.equal((await h.me(user)).hasAccess, false, "newer verified state wins");
    });

    it("a NEWER renewal after an expiration does reactivate (the customer re-subscribed)", async () => {
        const user = await h.createUser();
        const now = Date.now();
        const ids = { originalTransactionId: "W-RESUB", transactionId: "W-RESUB" };
        await h.webhook(rcWebhookBody({ appUserId: user.id, ...ids, eventTimestampMs: now - 5 * HOUR }));
        await h.webhook(rcWebhookBody({ appUserId: user.id, type: "EXPIRATION", ...ids, eventTimestampMs: now - 4 * HOUR, expirationMs: now - 4 * HOUR }));
        assert.equal((await h.me(user)).hasAccess, false);
        const renewal = await h.webhook(
            rcWebhookBody({ appUserId: user.id, type: "RENEWAL", ...ids, eventTimestampMs: now - HOUR, expirationMs: now + 30 * DAY })
        );
        assert.equal(renewal.json().result, "processed");
        assert.equal((await h.me(user)).hasAccess, true);
    });

    it("an event older than what a server-side read already established is ignored", async () => {
        const user = await h.createUser();
        h.rc.answer(user.id, rcSubscriberResponse({ storeTransactionId: "W-VS-SYNC", expiresInMs: 30 * DAY }));
        await h.sync(user, { action: "purchase" });

        const stale = await h.webhook(
            rcWebhookBody({
                appUserId: user.id,
                type: "EXPIRATION",
                originalTransactionId: "W-VS-SYNC",
                transactionId: "W-VS-SYNC",
                eventTimestampMs: Date.now() - 2 * DAY,
                expirationMs: Date.now() - 2 * DAY,
            })
        );
        assert.equal(stale.json().result, "stale");
        assert.equal((await h.me(user)).hasAccess, true);
    });
});

describe("lifecycle events", () => {
    const start = async (user: { id: string }, key: string) =>
        h.webhook(rcWebhookBody({ appUserId: user.id, originalTransactionId: key, transactionId: key, eventTimestampMs: Date.now() - 3 * HOUR }));

    it("renewal extends the period and stays active", async () => {
        const user = await h.createUser();
        await start(user, "L-RENEW");
        const farther = Date.now() + 60 * DAY;
        await h.webhook(rcWebhookBody({ appUserId: user.id, type: "RENEWAL", originalTransactionId: "L-RENEW", transactionId: "L-RENEW-2", expirationMs: farther, eventTimestampMs: Date.now() - HOUR }));
        const [row] = await h.ledger();
        assert.equal(new Date(row!.expires_at).getTime(), farther);
        assert.equal(row!.latest_transaction_id, "L-RENEW-2");
        assert.equal((await h.me(user)).hasAccess, true);
    });

    it("cancellation keeps access to the end of the paid period and turns auto-renew off", async () => {
        const user = await h.createUser();
        await start(user, "L-CANCEL");
        await h.webhook(rcWebhookBody({ appUserId: user.id, type: "CANCELLATION", cancelReason: "UNSUBSCRIBE", originalTransactionId: "L-CANCEL", transactionId: "L-CANCEL", eventTimestampMs: Date.now() - HOUR }));
        const me = await h.me(user);
        assert.equal(me.hasAccess, true);
        assert.equal(me.providerStatus, "cancelled");
        assert.equal(me.autoRenewing, false);
    });

    it("uncancellation restores auto-renew", async () => {
        const user = await h.createUser();
        await start(user, "L-UNCANCEL");
        await h.webhook(rcWebhookBody({ appUserId: user.id, type: "CANCELLATION", cancelReason: "UNSUBSCRIBE", originalTransactionId: "L-UNCANCEL", transactionId: "L-UNCANCEL", eventTimestampMs: Date.now() - 2 * HOUR }));
        await h.webhook(rcWebhookBody({ appUserId: user.id, type: "UNCANCELLATION", originalTransactionId: "L-UNCANCEL", transactionId: "L-UNCANCEL", eventTimestampMs: Date.now() - HOUR }));
        const me = await h.me(user);
        assert.equal(me.providerStatus, "active");
        assert.equal(me.autoRenewing, true);
    });

    it("expiration ends access", async () => {
        const user = await h.createUser();
        await start(user, "L-EXPIRE");
        await h.webhook(rcWebhookBody({ appUserId: user.id, type: "EXPIRATION", originalTransactionId: "L-EXPIRE", transactionId: "L-EXPIRE", eventTimestampMs: Date.now() - HOUR, expirationMs: Date.now() - HOUR }));
        assert.equal((await h.me(user)).hasAccess, false);
        assert.equal((await h.ledger())[0]!.status, "expired");
    });

    it("a refund ends access immediately, with the time it was revoked", async () => {
        const user = await h.createUser();
        await start(user, "L-REFUND");
        await h.webhook(rcWebhookBody({ appUserId: user.id, type: "CANCELLATION", cancelReason: "CUSTOMER_SUPPORT", originalTransactionId: "L-REFUND", transactionId: "L-REFUND", eventTimestampMs: Date.now() - HOUR }));
        assert.equal((await h.me(user)).hasAccess, false);
        const [row] = await h.ledger();
        assert.equal(row!.status, "refunded");
        assert.equal(row!.is_active, false);
        assert.ok(row!.revoked_at);
    });

    it("a reversed refund brings access back", async () => {
        const user = await h.createUser();
        await start(user, "L-REVERSED");
        await h.webhook(rcWebhookBody({ appUserId: user.id, type: "CANCELLATION", cancelReason: "CUSTOMER_SUPPORT", originalTransactionId: "L-REVERSED", transactionId: "L-REVERSED", eventTimestampMs: Date.now() - 2 * HOUR }));
        await h.webhook(rcWebhookBody({ appUserId: user.id, type: "REFUND_REVERSED", originalTransactionId: "L-REVERSED", transactionId: "L-REVERSED", eventTimestampMs: Date.now() - HOUR }));
        assert.equal((await h.me(user)).hasAccess, true);
    });

    it("a billing issue inside the grace period keeps access; after the grace period it is gone", async () => {
        const user = await h.createUser();
        const now = Date.now();
        await h.webhook(rcWebhookBody({ appUserId: user.id, originalTransactionId: "L-GRACE", transactionId: "L-GRACE", eventTimestampMs: now - 40 * DAY, expirationMs: now - 10 * 60 * 1000 }));
        await h.webhook(
            rcWebhookBody({ appUserId: user.id, type: "BILLING_ISSUE", originalTransactionId: "L-GRACE", transactionId: "L-GRACE", eventTimestampMs: now - HOUR, expirationMs: now - 10 * 60 * 1000, graceMs: 2 * DAY })
        );
        const inGrace = await h.me(user);
        assert.equal(inGrace.hasAccess, true);
        assert.equal(inGrace.providerStatus, "grace_period");

        await h.database.exec(`UPDATE store_entitlements SET grace_period_expires_at = now() - interval '1 hour', expires_at = now() - interval '2 days'`);
        assert.equal((await h.me(user)).hasAccess, false);
    });

    it("pausing does not revoke; only the expiration that follows does", async () => {
        const user = await h.createUser();
        await start(user, "L-PAUSE");
        await h.webhook(rcWebhookBody({ appUserId: user.id, type: "SUBSCRIPTION_PAUSED", originalTransactionId: "L-PAUSE", transactionId: "L-PAUSE", eventTimestampMs: Date.now() - HOUR }));
        assert.equal((await h.me(user)).hasAccess, true);
        await h.webhook(rcWebhookBody({ appUserId: user.id, type: "EXPIRATION", expirationReason: "SUBSCRIPTION_PAUSED", originalTransactionId: "L-PAUSE", transactionId: "L-PAUSE", eventTimestampMs: Date.now() - 1000, expirationMs: Date.now() - 1000 }));
        assert.equal((await h.me(user)).hasAccess, false);
    });

    it("an ended purchase for a chain we never held creates nothing", async () => {
        const user = await h.createUser();
        const response = await h.webhook(
            rcWebhookBody({ appUserId: user.id, type: "EXPIRATION", originalTransactionId: "L-NEVER", transactionId: "L-NEVER", expirationMs: Date.now() - HOUR })
        );
        assert.equal(response.json().result, "ignored");
        assert.deepEqual(await h.ledger(), []);
    });
});

describe("ownership is never moved by a provider event", () => {
    it("renewals reported under another RevenueCat user keep the subscription current and the owner unchanged", async () => {
        const owner = await h.createUser();
        const other = await h.createUser();
        await h.webhook(rcWebhookBody({ appUserId: owner.id, originalTransactionId: "O-1", transactionId: "O-1", eventTimestampMs: Date.now() - 3 * HOUR }));

        const farther = Date.now() + 90 * DAY;
        const response = await h.webhook(
            rcWebhookBody({ appUserId: other.id, type: "RENEWAL", originalTransactionId: "O-1", transactionId: "O-2", expirationMs: farther, eventTimestampMs: Date.now() - HOUR })
        );

        assert.equal(response.json().result, "conflict");
        const rows = await h.ledger();
        assert.equal(rows.length, 1);
        assert.equal(rows[0]!.owner_user_id, owner.id);
        assert.equal(new Date(rows[0]!.expires_at).getTime(), farther, "the paid-for period is still recorded");
        assert.equal((await h.me(owner)).hasAccess, true);
        assert.equal((await h.me(other)).hasAccess, false);
    });

    it("a TRANSFER event moves nothing", async () => {
        const owner = await h.createUser();
        const other = await h.createUser();
        await h.webhook(rcWebhookBody({ appUserId: owner.id, originalTransactionId: "T-1", transactionId: "T-1" }));
        const response = await h.webhook(
            rcWebhookBody({ appUserId: other.id, type: "TRANSFER", originalTransactionId: "T-1", transactionId: "T-1", extra: { transferred_from: [owner.id], transferred_to: [other.id] } })
        );
        assert.equal(response.statusCode, 200);
        assert.equal(response.json().result, "ignored");
        assert.equal((await h.ledger())[0]!.owner_user_id, owner.id);
        assert.equal((await h.me(other)).hasAccess, false);
    });

    it("an event does not claim an unowned purchase for the account it names", async () => {
        const user = await h.createUser();
        await h.webhook(rcWebhookBody({ appUserId: "$RCAnonymousID:zzz", originalTransactionId: "U-1", transactionId: "U-1", eventTimestampMs: Date.now() - 3 * HOUR }));
        await h.webhook(rcWebhookBody({ appUserId: user.id, type: "RENEWAL", originalAppUserId: "$RCAnonymousID:zzz", originalTransactionId: "U-1", transactionId: "U-2", eventTimestampMs: Date.now() - HOUR }));
        assert.equal((await h.ledger())[0]!.owner_user_id, null);
        assert.equal((await h.me(user)).hasAccess, false);
    });
});

describe("events that must not change anyone's access", () => {
    it("acknowledges and records TEST, informational and unknown events", async () => {
        for (const type of ["TEST", "INVOICE_ISSUANCE", "EXPERIMENT_ENROLLMENT", "SOMETHING_NEW_FROM_REVENUECAT"]) {
            const response = await h.webhook(rcWebhookBody({ type }));
            assert.equal(response.statusCode, 200, type);
            assert.equal(response.json().result, "ignored", type);
        }
        assert.deepEqual(await h.ledger(), []);
        assert.equal((await h.billingEvents("revenuecat")).length, 4);
    });

    it("never honours a store outage's temporary grant", async () => {
        const user = await h.createUser();
        const response = await h.webhook(rcWebhookBody({ appUserId: user.id, type: "TEMPORARY_ENTITLEMENT_GRANT", originalTransactionId: "G-1", transactionId: "G-1" }));
        assert.equal(response.json().result, "ignored");
        assert.equal((await h.me(user)).hasAccess, false);
    });

    it("ignores a purchase through a store this app does not sell through", async () => {
        const user = await h.createUser();
        for (const store of ["STRIPE", "PROMOTIONAL", "AMAZON", "TEST_STORE"]) {
            const response = await h.webhook(rcWebhookBody({ appUserId: user.id, store, originalTransactionId: `S-${store}`, transactionId: `S-${store}` }));
            assert.equal(response.json().result, "ignored", store);
        }
        assert.equal((await h.me(user)).hasAccess, false);
    });

    it("an entitlement that is not Pro cannot create access", async () => {
        const user = await h.createUser();
        const response = await h.webhook(rcWebhookBody({ appUserId: user.id, entitlementIds: ["some_other_entitlement"], originalTransactionId: "E-1", transactionId: "E-1" }));
        assert.equal(response.json().result, "ignored");
        assert.equal((await h.me(user)).hasAccess, false);
    });

    it("does not store subscriber attributes (they can hold email addresses)", async () => {
        const user = await h.createUser();
        await h.webhook(rcWebhookBody({ appUserId: user.id }));
        const [event] = await h.billingEvents("revenuecat");
        assert.ok(!JSON.stringify(event!.payload_json).includes("person@example.com"));
        assert.ok(!h.logs().includes("person@example.com"));
    });
});

describe("a failure is retried, never acknowledged", () => {
    it("rolls the whole event back, answers 5xx, and the retry is then processed", async () => {
        const user = await h.createUser();
        await h.database.exec(`
            CREATE FUNCTION fail_store_entitlement_insert() RETURNS trigger AS $$
            BEGIN RAISE EXCEPTION 'simulated database failure'; END;
            $$ LANGUAGE plpgsql;
            CREATE TRIGGER fail_insert BEFORE INSERT ON store_entitlements FOR EACH ROW EXECUTE FUNCTION fail_store_entitlement_insert();
        `);
        const body = rcWebhookBody({ appUserId: user.id, originalTransactionId: "F-1", transactionId: "F-1" });

        const failed = await h.webhook(body);
        assert.equal(failed.statusCode, 500, "not acknowledged: RevenueCat will retry");
        assert.equal((await h.billingEvents("revenuecat")).length, 0, "the event id was NOT recorded, so the retry is not skipped as a duplicate");
        assert.deepEqual(await h.ledger(), []);

        await h.database.exec(`DROP TRIGGER fail_insert ON store_entitlements; DROP FUNCTION fail_store_entitlement_insert();`);
        const retried = await h.webhook(body);
        assert.equal(retried.statusCode, 200);
        assert.equal(retried.json().result, "processed");
        assert.equal((await h.me(user)).hasAccess, true);
    });
});
