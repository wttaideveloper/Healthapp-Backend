import { randomUUID } from "node:crypto";

import type { FastifyBaseLogger } from "fastify";

import type { DB } from "@db/index";
import { billingEvents, type SelectStoreEntitlement } from "@db/schema";
import { RevenueCatUnavailableError, type RevenueCatVerifier } from "./revenuecat.api";
import {
    applyObservation,
    mirrorRevenuecatSubscription,
    type ApplyResult,
    type ClaimMode,
} from "./revenuecat.ledger";
import { hasStoreAccess, isTerminalStatus, type PurchaseObservation } from "./revenuecat.model";
import { revenueCatObservationTransactions } from "@modules/billing-admin/billing.drafts";
import { recordTransaction } from "@modules/billing-admin/billing.transactions";

/**
 * "Sync" for the signed-in user.
 *
 * The identity is the authenticated account, nothing else: RevenueCat is asked about the customer whose App User ID is
 * the JWT's user id. The client contributes at most the ACTION (what the person did: bought, restored, or the app just
 * checked), which decides whether an unclaimed purchase may be claimed. What the client says about the purchase
 * (active?, expiry?, transaction ids?) is not read at all.
 */

export type SyncAction = "purchase" | "restore" | "status_check";

export type SyncVerification = {
    /**
     * entitled              RevenueCat confirms Pro and it is on this account
     * claim_required        RevenueCat confirms a purchase that nobody has claimed (for example one made while signed
     *                       out); the person must Restore Purchases from this account to attach it
     * no_active_entitlement RevenueCat answered: no active Pro purchase for this account (yet)
     */
    result: "entitled" | "claim_required" | "no_active_entitlement";
    verifiedAt: string;
};

export type SyncOutcome =
    | { kind: "ok"; verification: SyncVerification }
    /** The purchase is already linked to another HealthAge account. Nothing was changed. */
    | { kind: "conflict"; verification: SyncVerification };

export { RevenueCatUnavailableError };

export function claimModeFor(action: SyncAction, originalAppUserId: string | null, userId: string): ClaimMode {
    // Buying or restoring is the person saying "this purchase is mine": an unclaimed purchase may be attached.
    if (action === "purchase" || action === "restore") return "any_unowned";
    // A background check only records a purchase RevenueCat has always known under this exact account. A customer that
    // was first known under another id (typically an anonymous one that was merged in at sign-in) must be restored.
    return originalAppUserId === userId ? "new_rows" : "none";
}

export async function syncUserEntitlement(
    app: { db: DB; log: FastifyBaseLogger; revenueCat: RevenueCatVerifier },
    userId: string,
    action: SyncAction,
    now: Date = new Date()
): Promise<SyncOutcome> {
    // Throws RevenueCatUnavailableError when RevenueCat cannot be asked. Nothing below runs then, so nothing is
    // granted and nothing is revoked on the strength of an outage.
    const verified = await app.revenueCat.verifyCustomer(userId);
    const claim = claimModeFor(action, verified.originalAppUserId, userId);
    const verifiedAt = verified.verifiedAt.toISOString();

    const results = await app.db.transaction(async (tx) => {
        const applied: Array<{ observation: PurchaseObservation; result: ApplyResult }> = [];
        for (const observation of verified.observations) {
            const result = await applyObservation(tx, observation, { claimantUserId: userId, claim, now });
            applied.push({ observation, result });

            if (result.outcome === "created" || result.outcome === "updated" || result.outcome === "claimed") {
                if (result.row.ownerUserId === userId) {
                    await mirrorRevenuecatSubscription(tx, result.row, "revenuecat_api", now);
                }
            }

            // Put the purchase on the admin transaction history too (the API gives dates, not prices; the webhook fills
            // the money in). A purchase owned by another account is not this person's to record.
            if (result.outcome !== "conflict" && result.outcome !== "ignored") {
                for (const draft of revenueCatObservationTransactions(observation, result.row, "api_sync")) {
                    await recordTransaction(tx, draft);
                }
            }

            if (result.outcome === "claimed" || result.outcome === "conflict") {
                await tx.insert(billingEvents).values({
                    provider: "revenuecat",
                    eventId: `sync:${randomUUID()}`,
                    eventType: result.outcome === "claimed" ? "sync.claimed" : "sync.ownership_conflict",
                    status: result.outcome === "claimed" ? "processed" : "conflict",
                    detail: action,
                    userId,
                    payloadJson: {
                        action,
                        store: observation.store,
                        originalTransactionId: result.row.originalTransactionId,
                        // Who owns it is for support to read in the ledger, not for a response or a log line.
                    },
                });
            }
        }
        return applied;
    });

    const conflict = results.some((entry) => entry.result.outcome === "conflict");
    if (conflict) {
        app.log.warn({ userId, action }, "RevenueCat purchase is already linked to another account");
        return { kind: "conflict", verification: { result: "no_active_entitlement", verifiedAt } };
    }

    const rows = results.flatMap((entry) =>
        "row" in entry.result ? [{ row: entry.result.row, observation: entry.observation }] : []
    );
    const entitled = rows.some(({ row }) => row.ownerUserId === userId && hasStoreAccess(row, now));
    const unclaimed = rows.some(
        ({ row, observation }) => row.ownerUserId === null && !isTerminalStatus(observation.status)
    );

    const result: SyncVerification["result"] = entitled ? "entitled" : unclaimed ? "claim_required" : "no_active_entitlement";
    return { kind: "ok", verification: { result, verifiedAt } };
}

export type { SelectStoreEntitlement };
