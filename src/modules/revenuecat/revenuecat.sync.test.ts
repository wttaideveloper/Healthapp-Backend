import "../shopify/shopify.test-env";

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import {
    createBillingHarness,
    DAY,
    RC_SECRET_KEY,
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

const SYNC_URL = "/api/v1/entitlements/revenuecat/sync";

describe("sync requires an authenticated account", () => {
    it("rejects a guest purchase sync and never asks RevenueCat anything", async () => {
        const response = await h.app.inject({
            method: "POST",
            url: SYNC_URL,
            headers: { "content-type": "application/json" },
            payload: JSON.stringify({ action: "purchase" }),
        });
        assert.equal(response.statusCode, 401);
        assert.deepEqual(h.rc.calls, []);
        assert.deepEqual(await h.ledger(), []);
    });

    it("rejects a guest restore the same way", async () => {
        const response = await h.app.inject({
            method: "POST",
            url: SYNC_URL,
            headers: { "content-type": "application/json" },
            payload: JSON.stringify({ action: "restore", isActive: true, originalTransactionId: "999" }),
        });
        assert.equal(response.statusCode, 401);
        assert.deepEqual(h.rc.calls, []);
        assert.deepEqual(await h.ledger(), []);
    });

    it("rejects a malformed or foreign token", async () => {
        for (const authorization of ["Bearer not-a-jwt", "Bearer ", "Basic abc"]) {
            const response = await h.app.inject({
                method: "POST",
                url: SYNC_URL,
                headers: { authorization, "content-type": "application/json" },
                payload: JSON.stringify({ action: "purchase" }),
            });
            assert.equal(response.statusCode, 401, authorization);
        }
        assert.deepEqual(h.rc.calls, []);
    });

    it("rejects a disabled account even with a still-valid token", async () => {
        const user = await h.createUser({ status: "disabled" });
        const response = await h.sync(user);
        assert.equal(response.statusCode, 401);
        assert.deepEqual(h.rc.calls, []);
    });
});

describe("the client cannot grant itself Pro", () => {
    it("ignores a claimed active status, expiry, transaction ids and product when RevenueCat knows of no purchase", async () => {
        const user = await h.createUser();
        h.rc.answer(user.id, rcSubscriberResponse({ noEntitlement: true }));

        const response = await h.sync(user, {
            action: "purchase",
            platform: "ios",
            entitlementId: "pro",
            isActive: true,
            autoRenewing: true,
            expiryDate: "2099-01-01T00:00:00.000Z",
            productId: "healthage_pro_annual",
            transactionId: "FORGED-1",
            originalTransactionId: "FORGED-1",
            customerInfo: { entitlementsActive: ["pro"] },
        });

        assert.equal(response.statusCode, 200);
        const body = response.json();
        assert.equal(body.data.hasAccess, false);
        assert.equal(body.verification.result, "no_active_entitlement");
        assert.deepEqual(await h.ledger(), [], "nothing was written on the strength of the claim");
        assert.equal((await h.me(user)).hasAccess, false);
    });

    it("asks RevenueCat about the AUTHENTICATED account even when the body names someone else", async () => {
        const attacker = await h.createUser();
        const victim = await h.createUser();
        h.rc.answer(victim.id, rcSubscriberResponse({ storeTransactionId: "VICTIM-TX" }));

        const response = await h.sync(attacker, {
            action: "restore",
            appUserId: victim.id,
            userId: victim.id,
            customerInfo: { originalAppUserId: victim.id },
        });

        assert.equal(response.statusCode, 200);
        assert.deepEqual(h.rc.calls, [attacker.id], "only the signed-in account was looked up");
        assert.equal(response.json().data.hasAccess, false);
        assert.deepEqual(await h.ledger(), []);
        assert.equal((await h.me(victim)).hasAccess, false, "and the victim was not touched either");
    });
});

describe("an authenticated purchase is verified and associated", () => {
    it("grants Pro only after RevenueCat confirms it, bound to the signed-in account", async () => {
        const user = await h.createUser();
        h.rc.answer(user.id, rcSubscriberResponse({ storeTransactionId: "TX-100" }));

        const response = await h.sync(user, { action: "purchase" });
        assert.equal(response.statusCode, 200);
        const body = response.json();
        assert.equal(body.ok, true);
        assert.equal(body.verification.result, "entitled");
        assert.equal(body.data.hasAccess, true);
        assert.equal(body.data.source, "individual_iap");
        assert.equal(body.data.individual.provider, "revenuecat");
        assert.equal(body.data.individual.verified, true);
        assert.equal(body.data.autoRenewing, true);

        const [row] = await h.ledger();
        assert.equal(row!.owner_user_id, user.id);
        assert.equal(row!.last_verified_source, "revenuecat_api");
        assert.equal(row!.status, "active");
        assert.ok(row!.owner_claimed_at);

        assert.equal((await h.me(user)).hasAccess, true, "GET /me, the client's refresh, agrees");
    });

    it("is duplicate-safe: syncing again changes nothing and never creates a second purchase", async () => {
        const user = await h.createUser();
        h.rc.answer(user.id, rcSubscriberResponse({ storeTransactionId: "TX-200" }));

        for (let i = 0; i < 3; i += 1) {
            assert.equal((await h.sync(user, { action: i === 0 ? "purchase" : "status_check" })).statusCode, 200);
        }
        assert.equal((await h.ledger()).length, 1);
        const mirror = await h.database.rows(`SELECT * FROM revenuecat_subscriptions`);
        assert.equal(mirror.length, 1);
    });

    it("concurrent syncs of the same purchase leave exactly one row owned by one account", async () => {
        const user = await h.createUser();
        h.rc.answer(user.id, rcSubscriberResponse({ storeTransactionId: "TX-RACE" }));

        const responses = await Promise.all(Array.from({ length: 6 }, () => h.sync(user, { action: "purchase" })));
        assert.deepEqual(responses.map((response) => response.statusCode), [200, 200, 200, 200, 200, 200]);
        const rows = await h.ledger();
        assert.equal(rows.length, 1);
        assert.equal(rows[0]!.owner_user_id, user.id);
    });

    it("a signed-in FREE user can purchase: they have no access before and Pro after", async () => {
        const user = await h.createUser();
        assert.equal((await h.me(user)).hasAccess, false);
        h.rc.answer(user.id, rcSubscriberResponse({ storeTransactionId: "TX-FREE" }));
        assert.equal((await h.sync(user, { action: "purchase" })).json().data.hasAccess, true);
    });
});

describe("a purchase belongs to one account", () => {
    it("answers 409 when the purchase is already linked to another account, and changes nothing", async () => {
        const owner = await h.createUser();
        const other = await h.createUser();
        h.rc.answer(owner.id, rcSubscriberResponse({ storeTransactionId: "TX-SHARED" }));
        assert.equal((await h.sync(owner)).statusCode, 200);

        // RevenueCat now reports the same purchase under the other account (a restore on a shared Apple ID).
        h.rc.answer(other.id, rcSubscriberResponse({ storeTransactionId: "TX-SHARED" }));
        const response = await h.sync(other, { action: "restore" });

        assert.equal(response.statusCode, 409);
        assert.equal(response.json().code, "ENTITLEMENT_OWNED_BY_ANOTHER_USER");
        assert.ok(!response.body.includes(owner.id), "the other account's id is never revealed");

        const rows = await h.ledger();
        assert.equal(rows.length, 1);
        assert.equal(rows[0]!.owner_user_id, owner.id, "never auto-transferred");
        assert.equal((await h.me(owner)).hasAccess, true, "the owner keeps Pro");
        assert.equal((await h.me(other)).hasAccess, false, "the other account does not get it");

        const events = await h.billingEvents("revenuecat");
        assert.ok(events.some((event) => event.event_type === "sync.ownership_conflict" && event.user_id === other.id));
    });

    it("never transfers on a later sync either, even a purchase action", async () => {
        const owner = await h.createUser();
        const other = await h.createUser();
        h.rc.answer(owner.id, rcSubscriberResponse({ storeTransactionId: "TX-SHARED-2" }));
        await h.sync(owner);
        h.rc.answer(other.id, rcSubscriberResponse({ storeTransactionId: "TX-SHARED-2" }));
        for (const action of ["purchase", "restore", "status_check"]) {
            assert.equal((await h.sync(other, { action })).statusCode, 409, action);
        }
        assert.equal((await h.ledger())[0]!.owner_user_id, owner.id);
    });

    it("matches the same purchase through a newer transaction id once the webhook has recorded it", async () => {
        const owner = await h.createUser();
        const other = await h.createUser();
        // The webhook knows the purchase chain (original id) and its latest renewal id.
        await h.webhook(
            rcWebhookBody({ type: "RENEWAL", appUserId: owner.id, originalTransactionId: "ORIG-1", transactionId: "RENEW-9" })
        );
        h.rc.answer(other.id, rcSubscriberResponse({ storeTransactionId: "RENEW-9" }));
        assert.equal((await h.sync(other, { action: "restore" })).statusCode, 409);
    });
});

describe("purchases made while signed out", () => {
    const seedOrphan = async (transactionId: string) => {
        const response = await h.webhook(
            rcWebhookBody({
                appUserId: "$RCAnonymousID:00000000000000000000000000000001",
                originalTransactionId: transactionId,
                transactionId,
            })
        );
        assert.equal(response.statusCode, 200);
        assert.equal(response.json().result, "orphaned");
    };

    it("is recorded without an owner and not deleted", async () => {
        await seedOrphan("ORPHAN-1");
        const [row] = await h.ledger();
        assert.equal(row!.owner_user_id, null);
        assert.equal(row!.status, "active");
    });

    it("is NOT assigned to whoever signs in next by a background status check", async () => {
        await seedOrphan("ORPHAN-2");
        const user = await h.createUser();
        // The SDK merged the anonymous customer into the signed-in one: RevenueCat reports it under the account.
        h.rc.answer(user.id, rcSubscriberResponse({ storeTransactionId: "ORPHAN-2" }), {
            originalAppUserId: "$RCAnonymousID:00000000000000000000000000000001",
        });

        const response = await h.sync(user, { action: "status_check" });
        assert.equal(response.statusCode, 200);
        assert.equal(response.json().verification.result, "claim_required");
        assert.equal(response.json().data.hasAccess, false);
        assert.equal((await h.ledger())[0]!.owner_user_id, null);
    });

    it("is recovered when the signed-in person restores it: verified and unowned, so it is attached to them", async () => {
        await seedOrphan("ORPHAN-3");
        const user = await h.createUser();
        h.rc.answer(user.id, rcSubscriberResponse({ storeTransactionId: "ORPHAN-3" }), {
            originalAppUserId: "$RCAnonymousID:00000000000000000000000000000001",
        });

        const response = await h.sync(user, { action: "restore" });
        assert.equal(response.statusCode, 200);
        assert.equal(response.json().verification.result, "entitled");
        assert.equal(response.json().data.hasAccess, true);
        const rows = await h.ledger();
        assert.equal(rows.length, 1, "the same purchase, not a copy");
        assert.equal(rows[0]!.owner_user_id, user.id);

        const events = await h.billingEvents("revenuecat");
        assert.ok(events.some((event) => event.event_type === "sync.claimed" && event.user_id === user.id));
    });

    it("a background check records a purchase RevenueCat has ALWAYS known under this exact account (webhook and purchase sync both lost)", async () => {
        const user = await h.createUser();
        h.rc.answer(user.id, rcSubscriberResponse({ storeTransactionId: "CLEAN-1" }), { originalAppUserId: user.id });

        const response = await h.sync(user, { action: "status_check" });
        assert.equal(response.json().verification.result, "entitled");
        assert.equal((await h.ledger())[0]!.owner_user_id, user.id);
        assert.equal((await h.me(user)).hasAccess, true);
    });

    it("a background check on a purchase of anonymous origin, with no record at all, keeps it UNOWNED until restored", async () => {
        const user = await h.createUser();
        h.rc.answer(user.id, rcSubscriberResponse({ storeTransactionId: "MERGED-1" }), {
            originalAppUserId: "$RCAnonymousID:00000000000000000000000000000002",
        });

        const check = await h.sync(user, { action: "status_check" });
        assert.equal(check.json().verification.result, "claim_required");
        assert.equal(check.json().data.hasAccess, false);
        assert.equal((await h.ledger())[0]!.owner_user_id, null, "recorded, not lost, and not assigned");

        const restore = await h.sync(user, { action: "restore" });
        assert.equal(restore.json().verification.result, "entitled");
        assert.equal((await h.ledger()).length, 1);
        assert.equal((await h.ledger())[0]!.owner_user_id, user.id);
    });

    it("a second account cannot then claim the same recovered purchase", async () => {
        await seedOrphan("ORPHAN-4");
        const first = await h.createUser();
        const second = await h.createUser();
        h.rc.answer(first.id, rcSubscriberResponse({ storeTransactionId: "ORPHAN-4" }));
        await h.sync(first, { action: "restore" });
        h.rc.answer(second.id, rcSubscriberResponse({ storeTransactionId: "ORPHAN-4" }));
        assert.equal((await h.sync(second, { action: "restore" })).statusCode, 409);
    });
});

describe("RevenueCat cannot be reached", () => {
    it("answers a retryable 503, grants nothing and does not touch what was last verified", async () => {
        const user = await h.createUser();
        h.rc.answer(user.id, rcSubscriberResponse({ storeTransactionId: "TX-OUTAGE" }));
        await h.sync(user);
        const before = await h.ledger();

        h.rc.failWith("server_error");
        const response = await h.sync(user, { action: "status_check" });

        assert.equal(response.statusCode, 503);
        assert.equal(response.json().error.code, "SUBSCRIPTION_VERIFICATION_UNAVAILABLE");
        assert.equal(response.json().error.details.retryable, true);
        assert.ok(response.headers["retry-after"]);
        assert.deepEqual(await h.ledger(), before, "the stored entitlement is byte-for-byte unchanged");
        assert.equal((await h.me(user)).hasAccess, true, "a paying customer is not locked out by an outage");
    });

    it("an outage never grants access to someone who has none", async () => {
        const user = await h.createUser();
        h.rc.failWith("timeout");
        const response = await h.sync(user, { action: "purchase", isActive: true, expiryDate: "2099-01-01T00:00:00.000Z" });
        assert.equal(response.statusCode, 503);
        assert.equal((await h.me(user)).hasAccess, false);
        assert.deepEqual(await h.ledger(), []);
    });

    it("recovers by itself once RevenueCat is back", async () => {
        const user = await h.createUser();
        h.rc.answer(user.id, rcSubscriberResponse({ storeTransactionId: "TX-BACK" }));
        h.rc.failWith("network");
        assert.equal((await h.sync(user)).statusCode, 503);
        h.rc.recover();
        const response = await h.sync(user);
        assert.equal(response.statusCode, 200);
        assert.equal(response.json().data.hasAccess, true);
    });

    it("a wrong secret key is reported as not retryable and its value is never logged or returned", async () => {
        const user = await h.createUser();
        h.rc.failWith("unauthorized");
        const response = await h.sync(user);
        assert.equal(response.statusCode, 503);
        assert.equal(response.json().error.details.retryable, false);
        assert.ok(!response.body.includes(RC_SECRET_KEY));
        assert.ok(!h.logs().includes(RC_SECRET_KEY));
    });
});

describe("a purchase that has not reached RevenueCat's servers yet", () => {
    it("is reported as 'not yet verified', not as a failure, and succeeds when RevenueCat catches up", async () => {
        const user = await h.createUser();
        h.rc.answer(user.id, rcSubscriberResponse({ noEntitlement: true }));
        const early = await h.sync(user, { action: "purchase" });
        assert.equal(early.statusCode, 200);
        assert.equal(early.json().verification.result, "no_active_entitlement");
        assert.equal(early.json().data.hasAccess, false);

        h.rc.answer(user.id, rcSubscriberResponse({ storeTransactionId: "TX-LATE" }));
        const late = await h.sync(user, { action: "purchase" });
        assert.equal(late.json().verification.result, "entitled");
        assert.equal(late.json().data.hasAccess, true);
    });

    it("the webhook arriving after the sync does not duplicate or downgrade the purchase", async () => {
        const user = await h.createUser();
        h.rc.answer(user.id, rcSubscriberResponse({ storeTransactionId: "TX-BOTH" }));
        await h.sync(user, { action: "purchase" });

        const webhook = await h.webhook(
            rcWebhookBody({ appUserId: user.id, originalTransactionId: "TX-BOTH", transactionId: "TX-BOTH" })
        );
        assert.equal(webhook.statusCode, 200);
        assert.equal((await h.ledger()).length, 1);
        assert.equal((await h.me(user)).hasAccess, true);
    });
});

describe("expiry, cancellation, refund", () => {
    it("a cancelled subscription keeps access until the paid period ends and stops auto-renewing", async () => {
        const user = await h.createUser();
        h.rc.answer(user.id, rcSubscriberResponse({ storeTransactionId: "TX-CANCEL", unsubscribed: true, expiresInMs: 10 * DAY }));
        const body = (await h.sync(user)).json();
        assert.equal(body.data.hasAccess, true);
        assert.equal(body.data.providerStatus, "cancelled");
        assert.equal(body.data.autoRenewing, false);
    });

    it("an expired subscription ends access", async () => {
        const user = await h.createUser();
        h.rc.answer(user.id, rcSubscriberResponse({ storeTransactionId: "TX-EXP-LIVE" }));
        await h.sync(user);
        assert.equal((await h.me(user)).hasAccess, true);

        h.rc.answer(user.id, rcSubscriberResponse({ storeTransactionId: "TX-EXP-LIVE", expiresInMs: -2 * DAY }));
        const body = (await h.sync(user, { action: "status_check" })).json();
        assert.equal(body.data.hasAccess, false);
        assert.equal((await h.ledger())[0]!.status, "expired");
        assert.equal((await h.ledger())[0]!.is_active, false);
    });

    it("a refunded subscription ends access immediately even though its period has not run out", async () => {
        const user = await h.createUser();
        h.rc.answer(user.id, rcSubscriberResponse({ storeTransactionId: "TX-REFUND" }));
        await h.sync(user);

        h.rc.answer(user.id, rcSubscriberResponse({ storeTransactionId: "TX-REFUND", refunded: true, expiresInMs: 20 * DAY }));
        const body = (await h.sync(user, { action: "status_check" })).json();
        assert.equal(body.data.hasAccess, false);
        const [row] = await h.ledger();
        assert.equal(row!.status, "refunded");
        assert.ok(row!.revoked_at);
    });

    it("an ended purchase RevenueCat reports for a chain we never held is not recorded or claimed", async () => {
        const user = await h.createUser();
        h.rc.answer(user.id, rcSubscriberResponse({ storeTransactionId: "TX-OLD", expiresInMs: -90 * DAY }));
        const body = (await h.sync(user, { action: "restore" })).json();
        assert.equal(body.verification.result, "no_active_entitlement");
        assert.deepEqual(await h.ledger(), []);
    });

    it("RevenueCat staying silent about a purchase never revokes it", async () => {
        const user = await h.createUser();
        h.rc.answer(user.id, rcSubscriberResponse({ storeTransactionId: "TX-SILENT" }));
        await h.sync(user);
        // A later answer with no entitlement at all (an identity mix-up on the client, for example) is not evidence of expiry.
        h.rc.answer(user.id, rcSubscriberResponse({ noEntitlement: true }));
        const body = (await h.sync(user, { action: "status_check" })).json();
        assert.equal(body.data.hasAccess, true);
    });
});

describe("older, unverified records", () => {
    it("a legacy client-reported row keeps working until its own end date and is upgraded by verification", async () => {
        const user = await h.createUser();
        await h.database.exec(
            `INSERT INTO store_entitlements (platform, store, original_transaction_id, latest_transaction_id, product_id, entitlement_id, expires_at, is_active, owner_user_id, status)
             VALUES ('ios', 'app_store', 'LEGACY-1', 'LEGACY-1', 'healthage_pro_annual', 'pro', now() + interval '20 days', true, '${user.id}', 'active')`
        );
        const before = await h.me(user);
        assert.equal(before.hasAccess, true);
        assert.equal(before.individual.verified, false, "flagged as not server-verified");

        h.rc.answer(user.id, rcSubscriberResponse({ storeTransactionId: "LEGACY-1" }));
        await h.sync(user, { action: "status_check" });

        const after = await h.me(user);
        assert.equal(after.individual.verified, true);
        assert.equal((await h.ledger()).length, 1, "upgraded in place, no duplicate");
    });

    it("a legacy row is not revoked just because RevenueCat has no record under this account", async () => {
        const user = await h.createUser();
        await h.database.exec(
            `INSERT INTO store_entitlements (platform, store, original_transaction_id, expires_at, is_active, owner_user_id, status)
             VALUES ('ios', 'app_store', 'LEGACY-2', now() + interval '20 days', true, '${user.id}', 'active')`
        );
        h.rc.answer(user.id, rcSubscriberResponse({ noEntitlement: true }));
        await h.sync(user, { action: "status_check" });
        assert.equal((await h.me(user)).hasAccess, true);
    });
});

describe("accounts and devices", () => {
    it("account switching on one device never leaks one account's Pro to the other", async () => {
        const first = await h.createUser();
        const second = await h.createUser();
        h.rc.answer(first.id, rcSubscriberResponse({ storeTransactionId: "TX-DEVICE" }));
        await h.sync(first, { action: "purchase" });
        assert.equal((await h.me(first)).hasAccess, true);

        // The second person signs in on the same phone. RevenueCat knows nothing for them.
        const secondSync = await h.sync(second, { action: "status_check" });
        assert.equal(secondSync.json().data.hasAccess, false);
        assert.equal((await h.me(second)).hasAccess, false);
        // ...and the first person's access is intact when they come back.
        assert.equal((await h.me(first)).hasAccess, true);
    });

    it("access appears for an account as soon as it is authenticated: a purchase recorded earlier is returned by /me", async () => {
        const user = await h.createUser();
        // The purchase was made while the account was not signed in on this device; RevenueCat told us about it.
        await h.webhook(rcWebhookBody({ appUserId: user.id, originalTransactionId: "TX-EARLY", transactionId: "TX-EARLY" }));
        // Sign-in = a fresh token; the very next refresh sees Pro without any purchase screen involved.
        const me = await h.me(user);
        assert.equal(me.hasAccess, true);
        assert.equal(me.source, "individual_iap");
    });

    it("an old ended purchase never hides a current one", async () => {
        const user = await h.createUser();
        await h.database.exec(
            `INSERT INTO store_entitlements (platform, store, original_transaction_id, expires_at, is_active, owner_user_id, status, last_verified_at)
             VALUES ('ios', 'app_store', 'OLD-ENDED', now() - interval '200 days', false, '${user.id}', 'expired', now() - interval '200 days'),
                    ('ios', 'app_store', 'NEW-LIVE', now() + interval '200 days', true, '${user.id}', 'active', now())`
        );
        assert.equal((await h.me(user)).hasAccess, true);
    });
});

describe("secrets and receipts stay out of logs and responses", () => {
    it("never logs the RevenueCat secret key, the webhook secret or the access token", async () => {
        const user = await h.createUser();
        h.rc.answer(user.id, rcSubscriberResponse({ storeTransactionId: "TX-LOG" }));
        const token = h.tokenFor(user);
        await h.sync(user);
        await h.webhook(rcWebhookBody({ appUserId: user.id }));
        await h.webhook(rcWebhookBody({ appUserId: user.id }), "wrong-secret");
        const logs = h.logs();
        assert.ok(!logs.includes(RC_SECRET_KEY));
        assert.ok(!logs.includes(WEBHOOK_AUTH));
        assert.ok(!logs.includes("wrong-secret"));
        assert.ok(!logs.includes(token));
    });
});
