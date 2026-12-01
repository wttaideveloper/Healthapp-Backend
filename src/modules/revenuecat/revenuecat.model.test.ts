import "../shopify/shopify.test-env";

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createRevenueCatClient, RevenueCatUnavailableError } from "./revenuecat.api";
import {
    deriveState,
    hasStoreAccess,
    isUserIdShaped,
    RENEWAL_CONFIRMATION_GRACE_MS,
    type StateFacts,
    type StoreAccessRow,
} from "./revenuecat.model";
import { mapEvent, ownerCandidateFor, webhookEventSchema, type RevenueCatWebhookEvent } from "./revenuecat.webhook";
import { DAY, RC_SECRET_KEY, rcSubscriberResponse, rcWebhookBody } from "./revenuecat.test-env";

const NOW = new Date("2026-12-02T12:00:00.000Z");
const at = (offsetMs: number) => new Date(NOW.getTime() + offsetMs);

const facts = (overrides: Partial<StateFacts>): StateFacts => ({
    expiresAt: at(30 * DAY),
    gracePeriodExpiresAt: null,
    periodType: "NORMAL",
    cancelled: false,
    billingIssue: false,
    paused: false,
    refundedAt: null,
    revokedAt: null,
    expired: false,
    ...overrides,
});

describe("subscription state", () => {
    it("represents every state the product needs", () => {
        assert.equal(deriveState(facts({}), NOW).status, "active");
        assert.equal(deriveState(facts({ periodType: "TRIAL" }), NOW).status, "trialing");
        assert.equal(deriveState(facts({ cancelled: true }), NOW).status, "cancelled");
        assert.equal(deriveState(facts({ billingIssue: true }), NOW).status, "billing_issue");
        assert.equal(deriveState(facts({ billingIssue: true, expiresAt: at(-1000), gracePeriodExpiresAt: at(DAY) }), NOW).status, "grace_period");
        assert.equal(deriveState(facts({ paused: true }), NOW).status, "paused");
        assert.equal(deriveState(facts({ expired: true }), NOW).status, "expired");
        assert.equal(deriveState(facts({ expiresAt: at(-1000) }), NOW).status, "expired");
        assert.equal(deriveState(facts({ refundedAt: at(-500) }), NOW).status, "refunded");
        assert.equal(deriveState(facts({ revokedAt: at(-500) }), NOW).status, "revoked");
    });

    it("a cancelled subscription keeps access until the end of the period that was paid for", () => {
        const state = deriveState(facts({ cancelled: true }), NOW);
        assert.equal(state.isActive, true);
        assert.equal(state.autoRenewing, false);
    });

    it("a refund beats everything else, including an unexpired period", () => {
        const state = deriveState(facts({ refundedAt: at(-1), cancelled: true, billingIssue: true }), NOW);
        assert.equal(state.status, "refunded");
        assert.equal(state.isActive, false);
        assert.ok(state.revokedAt);
    });
});

describe("store access", () => {
    const row = (overrides: Partial<StoreAccessRow>): StoreAccessRow => ({
        isActive: true,
        status: "active",
        expiresAt: at(DAY),
        gracePeriodExpiresAt: null,
        autoRenewing: true,
        lastVerifiedAt: at(-DAY),
        ...overrides,
    });

    it("grants access inside the paid period and none after an explicit end", () => {
        assert.equal(hasStoreAccess(row({}), NOW), true);
        assert.equal(hasStoreAccess(row({ isActive: false, status: "expired" }), NOW), false);
        assert.equal(hasStoreAccess(row({ status: "refunded", isActive: false }), NOW), false);
        assert.equal(hasStoreAccess(row({ status: "revoked" }), NOW), false, "a terminal status wins even if is_active was left on");
    });

    it("grace period extends access past the expiry date", () => {
        const lapsed = row({ status: "grace_period", expiresAt: at(-DAY), gracePeriodExpiresAt: at(DAY) });
        assert.equal(hasStoreAccess(lapsed, NOW), true);
        assert.equal(hasStoreAccess({ ...lapsed, gracePeriodExpiresAt: at(-1000) }, NOW), false);
    });

    it("a renewing, verified subscription gets a short window for the renewal notification, nothing more", () => {
        const justLapsed = row({ expiresAt: at(-60 * 60 * 1000) });
        assert.equal(hasStoreAccess(justLapsed, NOW), true, "an hour late is still inside the confirmation window");
        const longLapsed = row({ expiresAt: at(-RENEWAL_CONFIRMATION_GRACE_MS - 1000) });
        assert.equal(hasStoreAccess(longLapsed, NOW), false);
        assert.equal(hasStoreAccess(row({ expiresAt: at(-1000), autoRenewing: false, status: "cancelled" }), NOW), false, "a cancelled subscription gets no extra time");
        assert.equal(hasStoreAccess(row({ expiresAt: at(-1000), lastVerifiedAt: null }), NOW), false, "a legacy, never-verified row gets no extra time");
    });

    it("a legacy row without an expiry keeps the old open-ended behaviour", () => {
        assert.equal(hasStoreAccess(row({ expiresAt: null, lastVerifiedAt: null }), NOW), true);
    });
});

describe("webhook events -> observations", () => {
    const config = { entitlementId: "pro", acceptSandbox: true };
    const eventOf = (input: Parameters<typeof rcWebhookBody>[0]): RevenueCatWebhookEvent =>
        webhookEventSchema.parse(rcWebhookBody(input).event);

    it("maps each event type to the right state", () => {
        const mapped = (input: Parameters<typeof rcWebhookBody>[0]) => {
            const result = mapEvent(eventOf(input), config, new Date());
            assert.equal(result.kind, "observation");
            return result.kind === "observation" ? result.observation : (undefined as never);
        };
        assert.equal(mapped({ type: "INITIAL_PURCHASE" }).status, "active");
        assert.equal(mapped({ type: "INITIAL_PURCHASE", periodType: "TRIAL" }).status, "trialing");
        assert.equal(mapped({ type: "RENEWAL" }).status, "active");
        assert.equal(mapped({ type: "CANCELLATION", cancelReason: "UNSUBSCRIBE" }).status, "cancelled");
        assert.equal(mapped({ type: "CANCELLATION", cancelReason: "CUSTOMER_SUPPORT" }).status, "refunded");
        assert.equal(mapped({ type: "CANCELLATION", cancelReason: "BILLING_ERROR" }).status, "billing_issue");
        assert.equal(mapped({ type: "EXPIRATION" }).isActive, false);
        assert.equal(mapped({ type: "BILLING_ISSUE", graceMs: DAY }).status, "billing_issue");
        assert.equal(mapped({ type: "SUBSCRIPTION_PAUSED" }).status, "paused");
        assert.equal(mapped({ type: "UNCANCELLATION" }).autoRenewing, true);
    });

    it("ignores what must never grant access", () => {
        const reason = (input: Parameters<typeof rcWebhookBody>[0]) => {
            const result = mapEvent(eventOf(input), config, new Date());
            return result.kind === "ignored" ? result.reason : "OBSERVED";
        };
        assert.equal(reason({ type: "TRANSFER", extra: { transferred_from: ["a"], transferred_to: ["b"] } }), "transfer_not_applied");
        assert.equal(reason({ type: "TEMPORARY_ENTITLEMENT_GRANT" }), "temporary_grant_not_honoured");
        assert.equal(reason({ type: "TEST" }), "informational");
        assert.equal(reason({ type: "SOMETHING_NEW" }), "unhandled_type");
        assert.equal(reason({ store: "STRIPE" }), "unsupported_store");
        assert.equal(reason({ store: "PROMOTIONAL" }), "unsupported_store");
        assert.equal(reason({ expirationMs: null }), "missing_expiration", "never assume a subscription lasts forever");
        assert.equal(reason({ originalTransactionId: "", transactionId: "" }), "missing_transaction_id");
    });

    it("sandbox purchases are accepted by default and ignored when switched off", () => {
        const event = eventOf({ environment: "SANDBOX" });
        assert.equal(mapEvent(event, config, new Date()).kind, "observation");
        const off = mapEvent(event, { ...config, acceptSandbox: false }, new Date());
        assert.deepEqual(off, { kind: "ignored", reason: "sandbox_not_accepted" });
    });

    it("an event for a product that is not Pro may only touch a purchase already known", () => {
        const result = mapEvent(eventOf({ entitlementIds: ["something_else"] }), config, new Date());
        assert.equal(result.kind === "observation" && result.observation.requireExistingRow, true);
    });

    it("a far-future event timestamp cannot be used to freeze a purchase's ordering clock", () => {
        const now = new Date();
        const result = mapEvent(eventOf({ eventTimestampMs: now.getTime() + 400 * DAY }), config, now);
        assert.ok(result.kind === "observation");
        assert.ok(result.observation.observedAt.getTime() <= now.getTime() + 6 * 60 * 1000);
    });

    it("only a HealthAge-shaped App User ID with a clean history can become an owner", () => {
        const user = "6f1c1a52-5f07-4d62-8c53-0d3b3a0e7e11";
        assert.equal(isUserIdShaped(user), true);
        assert.equal(isUserIdShaped("$RCAnonymousID:abc"), false);
        assert.equal(ownerCandidateFor(eventOf({ appUserId: user })), user);
        assert.equal(ownerCandidateFor(eventOf({ appUserId: "$RCAnonymousID:abc" })), null);
        assert.equal(ownerCandidateFor(eventOf({ type: "RENEWAL", appUserId: user, originalAppUserId: "$RCAnonymousID:abc" })), null);
        assert.equal(ownerCandidateFor(eventOf({ type: "INITIAL_PURCHASE", appUserId: user, originalAppUserId: "$RCAnonymousID:abc" })), user);
    });
});

describe("RevenueCat REST client", () => {
    const client = (fetchImpl: typeof fetch, extra: { secretApiKey?: string; timeoutMs?: number } = {}) =>
        createRevenueCatClient({
            secretApiKey: "secretApiKey" in extra ? extra.secretApiKey : RC_SECRET_KEY,
            baseUrl: "https://rc.test",
            entitlementId: "pro",
            acceptSandbox: true,
            timeoutMs: extra.timeoutMs ?? 1000,
            fetchImpl,
        });
    const json = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status });
    const failure = async (promise: Promise<unknown>) => {
        try {
            await promise;
        } catch (error) {
            assert.ok(error instanceof RevenueCatUnavailableError, `expected an unavailable error, got ${String(error)}`);
            return error;
        }
        assert.fail("expected the call to be unavailable");
    };

    it("reads the signed-in customer with the secret key and asks for exactly that customer", async () => {
        let requested: { url: string; auth: string | null } | null = null;
        const verifier = client((async (url: string, init: RequestInit) => {
            requested = { url, auth: new Headers(init.headers).get("authorization") };
            return new Response(JSON.stringify(rcSubscriberResponse()), { status: 200 });
        }) as unknown as typeof fetch);

        const verified = await verifier.verifyCustomer("user id/with spaces");
        assert.equal(requested!.url, "https://rc.test/v1/subscribers/user%20id%2Fwith%20spaces");
        assert.equal(requested!.auth, `Bearer ${RC_SECRET_KEY}`);
        assert.equal(verified.observations.length, 1);
        assert.equal(verified.observations[0]!.status, "active");
    });

    it("NOT being able to ask is never confused with 'nothing active'", async () => {
        assert.equal((await failure(client(json(500, {})).verifyCustomer("u"))).reason, "server_error");
        assert.equal((await failure(client(json(503, {})).verifyCustomer("u"))).reason, "server_error");
        assert.equal((await failure(client(json(429, {})).verifyCustomer("u"))).reason, "rate_limited");
        assert.equal((await failure(client(json(401, {})).verifyCustomer("u"))).reason, "unauthorized");
        assert.equal((await failure(client(json(403, {})).verifyCustomer("u"))).reason, "unauthorized");
        assert.equal((await failure(client(json(400, {})).verifyCustomer("u"))).reason, "bad_response");
        assert.equal((await failure(client(async () => new Response("<html>", { status: 200 })).verifyCustomer("u"))).reason, "bad_response");
        assert.equal((await failure(client(json(200, { subscriber: "nope" })).verifyCustomer("u"))).reason, "bad_response");
        assert.equal((await failure(client(async () => { throw new TypeError("fetch failed"); }).verifyCustomer("u"))).reason, "network");
        assert.equal((await failure(client(json(200, {}), { secretApiKey: undefined }).verifyCustomer("u"))).reason, "not_configured");
    });

    it("times out instead of hanging a customer's request", async () => {
        const hang = ((_url: string, init: RequestInit) =>
            new Promise((_resolve, reject) => {
                init.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
            })) as unknown as typeof fetch;
        assert.equal((await failure(client(hang, { timeoutMs: 20 }).verifyCustomer("u"))).reason, "timeout");
    });

    it("an unconfigured key is a configuration problem, not a retryable outage", async () => {
        const error = await failure(client(json(200, {}), { secretApiKey: undefined }).verifyCustomer("u"));
        assert.equal(error.retryable, false);
    });

    it("answers 'no entitlement' only when RevenueCat actually says so", async () => {
        const verified = await client(json(200, rcSubscriberResponse({ noEntitlement: true }))).verifyCustomer("u");
        assert.deepEqual(verified.observations, []);
    });

    it("never offers a store this app does not sell through as a purchase", async () => {
        const verified = await client(json(200, rcSubscriberResponse({ store: "promotional" }))).verifyCustomer("u");
        assert.deepEqual(verified.observations, []);
        assert.equal(verified.ignoredUnsupportedStore, true);
    });

    it("derives cancelled / refunded / expired / billing-issue from what RevenueCat reports", async () => {
        const state = async (input: Parameters<typeof rcSubscriberResponse>[0]) =>
            (await client(json(200, rcSubscriberResponse(input))).verifyCustomer("u")).observations[0]!;
        assert.equal((await state({ unsubscribed: true })).status, "cancelled");
        assert.equal((await state({ refunded: true })).status, "refunded");
        assert.equal((await state({ expiresInMs: -DAY })).status, "expired");
        assert.equal((await state({ billingIssue: true, graceInMs: DAY })).status, "billing_issue");
        assert.equal((await state({ expiresInMs: -1000, billingIssue: true, graceInMs: DAY })).status, "grace_period");
        assert.equal((await state({ periodType: "trial" })).status, "trialing");
    });
});
