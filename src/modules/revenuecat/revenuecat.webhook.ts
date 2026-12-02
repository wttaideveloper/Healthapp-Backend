import { eq } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import z from "zod";

import type { DB } from "@db/index";
import { billingEvents, users, type SelectStoreEntitlement } from "@db/schema";
import { applyObservation, mirrorRevenuecatSubscription, type LedgerExecutor } from "./revenuecat.ledger";
import { revenueCatEventTransaction } from "@modules/billing-admin/billing.drafts";
import { recordTransaction, reverseRefund } from "@modules/billing-admin/billing.transactions";
import { recordUnmatchedCustomer, unmatchedReasonFor } from "@modules/billing-admin/billing.unmatched";
import {
    deriveState,
    isUserIdShaped,
    mapRevenueCatStore,
    parseDate,
    uniqueIds,
    type PurchaseObservation,
    type StateFacts,
} from "./revenuecat.model";

/**
 * RevenueCat webhook processing.
 *
 * The request is authenticated with the shared secret (see revenuecat.webhook.route.ts) before anything here runs, so
 * the event is RevenueCat's word, not a client's. Each event is applied inside ONE database transaction that also
 * records the event id: a redelivery finds the id and does nothing; a failure rolls everything back, the route answers
 * 5xx and RevenueCat retries. The event is never acknowledged before it is committed.
 */

const optionalMs = z.number().nullish();

export const webhookEventSchema = z
    .object({
        id: z.string().min(1).max(255),
        type: z.string().min(1).max(64),
        event_timestamp_ms: z.number().int().positive(),
        app_user_id: z.string().max(255).nullish(),
        original_app_user_id: z.string().max(255).nullish(),
        aliases: z.array(z.string().max(255)).max(1000).nullish(),
        product_id: z.string().max(255).nullish(),
        new_product_id: z.string().max(255).nullish(),
        entitlement_id: z.string().max(255).nullish(),
        entitlement_ids: z.array(z.string().max(255)).max(100).nullish(),
        period_type: z.string().max(32).nullish(),
        purchased_at_ms: optionalMs,
        expiration_at_ms: optionalMs,
        grace_period_expiration_at_ms: optionalMs,
        store: z.string().max(32).nullish(),
        environment: z.string().max(16).nullish(),
        transaction_id: z.string().max(255).nullish(),
        original_transaction_id: z.string().max(255).nullish(),
        cancel_reason: z.string().max(64).nullish(),
        expiration_reason: z.string().max(64).nullish(),
        transferred_from: z.array(z.string().max(255)).max(100).nullish(),
        transferred_to: z.array(z.string().max(255)).max(100).nullish(),
        // What RevenueCat reports about the money. All optional: a figure that is absent is shown as Unavailable.
        price: z.number().nullish(),
        price_in_purchased_currency: z.number().nullish(),
        currency: z.string().max(8).nullish(),
        tax_percentage: z.number().nullish(),
        commission_percentage: z.number().nullish(),
        takehome_percentage: z.number().nullish(),
    })
    .loose();

export const webhookBodySchema = z
    .object({
        api_version: z.string().nullish(),
        event: webhookEventSchema,
    })
    .loose();

export type RevenueCatWebhookEvent = z.infer<typeof webhookEventSchema>;

export type WebhookConfig = {
    entitlementId: string;
    acceptSandbox: boolean;
};

export type EventMapping =
    | { kind: "observation"; observation: PurchaseObservation; ownerCandidate: string | null }
    | { kind: "ignored"; reason: string };

/** A webhook may describe a moment slightly ahead of our clock; anything further ahead is not trusted as an ordering key. */
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;

const GRANT_TYPES = new Set([
    "INITIAL_PURCHASE",
    "RENEWAL",
    "UNCANCELLATION",
    "PRODUCT_CHANGE",
    "SUBSCRIPTION_EXTENDED",
    "REFUND_REVERSED",
]);

/** Events that carry nothing to apply to a subscription's access (acknowledged and recorded). */
const INFORMATIONAL_TYPES = new Set([
    "TEST",
    "INVOICE_ISSUANCE",
    "VIRTUAL_CURRENCY_TRANSACTION",
    "EXPERIMENT_ENROLLMENT",
    "PURCHASE_REDEEMED",
    "SUBSCRIBER_ALIAS",
    "PRICE_INCREASE_CONSENT_REQUIRED",
    "PRICE_INCREASE_CONSENT_APPROVED",
]);

const noFacts: StateFacts = {
    expiresAt: null,
    gracePeriodExpiresAt: null,
    periodType: null,
    cancelled: false,
    billingIssue: false,
    paused: false,
    refundedAt: null,
    revokedAt: null,
    expired: false,
};

/**
 * Who a brand-new purchase may be recorded under. The App User ID RevenueCat reports is the HealthAge account id the
 * app logged in with; it is only trusted as an owner when it looks like one and its history is clean. An anonymous
 * id, or a customer that was first known under another id (a purchase made signed out and merged later), is
 * recorded WITHOUT an owner and waits for the customer to restore it from their signed-in account.
 */
export function ownerCandidateFor(event: RevenueCatWebhookEvent): string | null {
    const appUserId = event.app_user_id ?? null;
    if (!isUserIdShaped(appUserId)) return null;
    // A purchase event names who bought at that moment; the merge history does not change that.
    if (event.type === "INITIAL_PURCHASE") return appUserId;
    const original = event.original_app_user_id ?? null;
    return !original || original === appUserId ? appUserId : null;
}

export function mapEvent(event: RevenueCatWebhookEvent, config: WebhookConfig, now: Date): EventMapping {
    if (event.type === "TRANSFER") {
        // RevenueCat moved a purchase between customers. Ownership never moves on a provider's say-so: the ledger
        // keeps the account that holds it and the new holder must be resolved by a person (see docs).
        return { kind: "ignored", reason: "transfer_not_applied" };
    }
    if (event.type === "TEMPORARY_ENTITLEMENT_GRANT") {
        // A store outage grant that nothing has verified. A real INITIAL_PURCHASE (or nothing) follows.
        return { kind: "ignored", reason: "temporary_grant_not_honoured" };
    }
    if (INFORMATIONAL_TYPES.has(event.type)) return { kind: "ignored", reason: "informational" };

    const isGrant = GRANT_TYPES.has(event.type);
    const isOther = ["CANCELLATION", "EXPIRATION", "BILLING_ISSUE", "SUBSCRIPTION_PAUSED"].includes(event.type);
    if (!isGrant && !isOther) return { kind: "ignored", reason: "unhandled_type" };

    const mapped = mapRevenueCatStore(event.store);
    if (!mapped) return { kind: "ignored", reason: "unsupported_store" };
    if (String(event.environment ?? "").toUpperCase() === "SANDBOX" && !config.acceptSandbox) {
        return { kind: "ignored", reason: "sandbox_not_accepted" };
    }

    const originalTransactionId = event.original_transaction_id?.trim() || null;
    const transactionId = event.transaction_id?.trim() || null;
    const transactionIds = uniqueIds([originalTransactionId, transactionId]);
    if (transactionIds.length === 0) return { kind: "ignored", reason: "missing_transaction_id" };

    const observedAtMs = Math.min(event.event_timestamp_ms, now.getTime() + MAX_CLOCK_SKEW_MS);
    const observedAt = new Date(observedAtMs);
    const expiresAt = parseDate(event.expiration_at_ms);
    const gracePeriodExpiresAt = parseDate(event.grace_period_expiration_at_ms);

    const facts: StateFacts = { ...noFacts, expiresAt, gracePeriodExpiresAt, periodType: event.period_type ?? null };

    switch (event.type) {
        case "CANCELLATION":
            if (event.cancel_reason === "CUSTOMER_SUPPORT") {
                // Refunds arrive as CANCELLATION with this reason: access ends now, not at the end of the period.
                facts.refundedAt = observedAt;
            } else if (event.cancel_reason === "BILLING_ERROR") {
                facts.billingIssue = true;
            } else {
                facts.cancelled = true;
            }
            break;
        case "EXPIRATION":
            facts.expired = true;
            break;
        case "BILLING_ISSUE":
            facts.billingIssue = true;
            break;
        case "SUBSCRIPTION_PAUSED":
            facts.paused = true;
            break;
        default:
            break;
    }

    // Anything that keeps or extends access needs an end date. Never assume "forever".
    if (!facts.expired && !facts.refundedAt && !expiresAt) return { kind: "ignored", reason: "missing_expiration" };
    if (facts.expired && !expiresAt) facts.expiresAt = observedAt;

    const state = deriveState(facts, observedAt);

    const entitlementIds = event.entitlement_ids ?? (event.entitlement_id ? [event.entitlement_id] : []);
    const rcAppUserId = event.app_user_id ?? event.original_app_user_id ?? "";

    return {
        kind: "observation",
        ownerCandidate: ownerCandidateFor(event),
        observation: {
            store: mapped.store,
            platform: mapped.platform,
            originalTransactionId,
            transactionIds,
            latestTransactionId: transactionId ?? originalTransactionId,
            productId: (event.type === "PRODUCT_CHANGE" ? event.new_product_id : null) ?? event.product_id ?? null,
            entitlementId: config.entitlementId,
            expiresAt: facts.expiresAt,
            gracePeriodExpiresAt,
            status: state.status,
            isActive: state.isActive,
            autoRenewing: state.autoRenewing,
            revokedAt: state.revokedAt,
            isSandbox: String(event.environment ?? "").toUpperCase() === "SANDBOX",
            observedAt,
            rcAppUserId,
            source: "revenuecat_webhook",
            // An event for a product that does not unlock Pro may only update a purchase we already hold.
            requireExistingRow: !entitlementIds.includes(config.entitlementId),
            // Only a purchase event says when the chain began. A renewal's purchased_at_ms is the renewal date.
            purchasedAt: event.type === "INITIAL_PURCHASE" ? parseDate(event.purchased_at_ms) : null,
            latestPurchaseAt: parseDate(event.purchased_at_ms),
            cancelledAt: event.type === "CANCELLATION" && !facts.refundedAt ? observedAt : null,
        },
    };
}

/** What is kept of an event: enough to audit it, never subscriber attributes (they can hold personal data). */
function auditPayload(event: RevenueCatWebhookEvent): Record<string, unknown> {
    return {
        id: event.id,
        type: event.type,
        event_timestamp_ms: event.event_timestamp_ms,
        app_user_id: event.app_user_id ?? null,
        original_app_user_id: event.original_app_user_id ?? null,
        product_id: event.product_id ?? null,
        entitlement_ids: event.entitlement_ids ?? null,
        store: event.store ?? null,
        environment: event.environment ?? null,
        transaction_id: event.transaction_id ?? null,
        original_transaction_id: event.original_transaction_id ?? null,
        expiration_at_ms: event.expiration_at_ms ?? null,
        cancel_reason: event.cancel_reason ?? null,
        expiration_reason: event.expiration_reason ?? null,
        transferred_from: event.transferred_from ?? null,
        transferred_to: event.transferred_to ?? null,
    };
}

export type WebhookResult = {
    result: "processed" | "duplicate" | "ignored" | "stale" | "orphaned" | "conflict";
    detail: string | null;
    userId: string | null;
};

/**
 * Puts the money an event reports on record (a payment, a renewal, a refund). Inside the same transaction as the event.
 * A purchase of a product that is not Pro, for a purchase we do not hold, is not ours to record.
 */
async function recordEventTransaction(
    tx: LedgerExecutor,
    event: RevenueCatWebhookEvent,
    observation: PurchaseObservation,
    row: SelectStoreEntitlement | null,
    ownerCandidate: string | null
): Promise<void> {
    const mapped = revenueCatEventTransaction(event, {
        userId: row?.ownerUserId ?? ownerCandidate,
        storeEntitlementId: row?.id ?? null,
        platform: observation.platform,
        isSandbox: observation.isSandbox,
        observedAt: observation.observedAt,
        originalTransactionId: row?.originalTransactionId ?? null,
    });
    if (!mapped) return;
    if (mapped.kind === "reverse") {
        await reverseRefund(tx, "revenuecat", mapped.refundKey, mapped.observedAt);
    } else {
        await recordTransaction(tx, mapped.draft);
    }
}

export async function processRevenueCatEvent(
    app: { db: DB; log: FastifyBaseLogger },
    event: RevenueCatWebhookEvent,
    config: WebhookConfig,
    now: Date = new Date()
): Promise<WebhookResult> {
    const mapping = mapEvent(event, config, now);

    return app.db.transaction(async (tx) => {
        // Claim the event id first. Same transaction as the state change: committed together or not at all.
        const [recorded] = await tx
            .insert(billingEvents)
            .values({
                provider: "revenuecat",
                eventId: event.id,
                eventType: event.type,
                payloadJson: auditPayload(event),
                status: "processed",
            })
            .onConflictDoNothing()
            .returning({ id: billingEvents.id });
        if (!recorded) return { result: "duplicate", detail: null, userId: null };

        const finish = async (result: WebhookResult["result"], detail: string | null, userId: string | null) => {
            await tx
                .update(billingEvents)
                .set({ status: result, detail, userId })
                .where(eq(billingEvents.id, recorded.id));
            return { result, detail, userId } satisfies WebhookResult;
        };

        if (mapping.kind === "ignored") return finish("ignored", mapping.reason, null);

        // The id RevenueCat reports only counts as an account when that account exists.
        let ownerCandidate = mapping.ownerCandidate;
        const reportedAppUserId = event.app_user_id ?? event.original_app_user_id ?? null;
        let accountExists = false;
        {
            // Whether the id RevenueCat reports is an existing account, even when its history keeps it from being an owner.
            const lookupId = ownerCandidate ?? (isUserIdShaped(reportedAppUserId) ? reportedAppUserId : null);
            if (lookupId) {
                const [account] = await tx.select({ id: users.id }).from(users).where(eq(users.id, lookupId)).limit(1);
                accountExists = Boolean(account);
                if (!account) ownerCandidate = null;
            }
        }

        const applied = await applyObservation(tx, mapping.observation, {
            claimantUserId: null,
            claim: "none",
            newRowOwnerUserId: ownerCandidate,
            now,
        });

        // History is history: the money is recorded whether or not this event also changed the purchase's state (a late
        // or replayed event is "stale" for state, but the payment really happened).
        const knownRow = applied.outcome === "ignored" ? null : applied.row;
        if (!(applied.outcome === "ignored" && mapping.observation.requireExistingRow)) {
            await recordEventTransaction(tx, event, mapping.observation, knownRow, ownerCandidate);
        }
        if (knownRow && !knownRow.ownerUserId && reportedAppUserId) {
            await recordUnmatchedCustomer(tx, {
                rcAppUserId: reportedAppUserId,
                reason: unmatchedReasonFor(reportedAppUserId, accountExists),
                source: "webhook",
                productId: event.product_id ?? null,
                storeEntitlementId: knownRow.id,
            });
        }

        if (applied.outcome === "ignored") return finish("ignored", applied.reason, null);
        if (applied.outcome === "stale") return finish("stale", "older_than_ledger", applied.row.ownerUserId);

        // outcome is created | updated | claimed (a webhook never claims) | conflict (a webhook is never a claimant)
        const row = applied.row;
        if (row.ownerUserId) await mirrorRevenuecatSubscription(tx, row, "revenuecat_webhook", now);

        if (!row.ownerUserId) return finish("orphaned", "no_account_for_app_user_id", null);
        if (ownerCandidate && row.ownerUserId !== ownerCandidate) {
            // The purchase belongs to another account than the one RevenueCat now reports. Its state is kept current
            // (the subscription is paid for) but the owner is not touched.
            app.log.warn({ eventId: event.id, type: event.type }, "RevenueCat event for a purchase owned by another account");
            return finish("conflict", "owned_by_other_account", row.ownerUserId);
        }
        return finish("processed", null, row.ownerUserId);
    });
}
