import { and, eq, inArray, or, sql } from "drizzle-orm";

import { revenuecatSubscriptions, storeEntitlements, type SelectStoreEntitlement } from "@db/schema";
import type { DB } from "@db/index";
import { hasStoreAccess, isTerminalStatus, type PurchaseObservation } from "./revenuecat.model";

/** The database or a transaction on it. */
export type LedgerExecutor = DB | Parameters<Parameters<DB["transaction"]>[0]>[0];

/**
 * How far an observation may take ownership of a purchase.
 *   none          never set an owner (the observation is recorded, nobody gets access from it);
 *   new_rows      a purchase the ledger has never seen may be recorded as owned by the claimant;
 *   any_unowned   additionally, a purchase already in the ledger WITHOUT an owner (for example one made while signed
 *                 out) may be claimed. Only an explicit purchase / restore by the signed-in user gets this.
 * Whatever the mode, a purchase that already has an owner is never reassigned.
 */
export type ClaimMode = "none" | "new_rows" | "any_unowned";

export type ApplyOptions = {
    /**
     * The signed-in account that is asking for access to this purchase (a sync). When it is set and the purchase
     * belongs to another account the result is a conflict. Always the authenticated user, never a client-supplied id.
     * A webhook passes null: it reports what the store says about the purchase and takes nothing for anyone.
     */
    claimantUserId: string | null;
    claim: ClaimMode;
    /**
     * Owner for a purchase the ledger has never seen, when the caller is not a claimant (a webhook whose App User ID
     * is a HealthAge account). Ignored when the purchase is already in the ledger.
     */
    newRowOwnerUserId?: string | null;
    now?: Date;
};

export type ApplyResult =
    | { outcome: "created" | "updated" | "claimed"; row: SelectStoreEntitlement }
    /** Older than what the ledger already holds: nothing was changed. */
    | { outcome: "stale"; row: SelectStoreEntitlement }
    /** Owned by a different account: nothing was changed and the owner was not touched. */
    | { outcome: "conflict"; row: SelectStoreEntitlement; ownerUserId: string }
    | { outcome: "ignored"; reason: "unknown_purchase" };

async function lockPurchase(tx: LedgerExecutor, store: string, ids: string[]): Promise<void> {
    // Serialises concurrent webhook / sync handling of the same purchase. Sorted so two callers never deadlock.
    for (const id of [...ids].sort()) {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${store}:${id}`}, 0))`);
    }
}

async function findMatches(tx: LedgerExecutor, observation: PurchaseObservation): Promise<SelectStoreEntitlement[]> {
    const ids = observation.transactionIds;
    if (ids.length === 0) return [];
    return tx
        .select()
        .from(storeEntitlements)
        .where(
            and(
                eq(storeEntitlements.store, observation.store),
                or(inArray(storeEntitlements.originalTransactionId, ids), inArray(storeEntitlements.latestTransactionId, ids))
            )
        )
        .for("update");
}

export async function applyObservation(
    tx: LedgerExecutor,
    observation: PurchaseObservation,
    options: ApplyOptions,
    attempt = 0
): Promise<ApplyResult> {
    const now = options.now ?? new Date();
    const { claimantUserId, claim } = options;
    const terminal = isTerminalStatus(observation.status);

    await lockPurchase(tx, observation.store, observation.transactionIds);
    const matches = await findMatches(tx, observation);

    if (matches.length === 0) {
        // An ended purchase for a chain the ledger never held changes nothing for anyone: do not invent a row.
        if (terminal || observation.requireExistingRow) return { outcome: "ignored", reason: "unknown_purchase" };

        const key = observation.originalTransactionId ?? observation.transactionIds[0];
        if (!key) return { outcome: "ignored", reason: "unknown_purchase" };

        const ownerUserId =
            options.newRowOwnerUserId ?? (claimantUserId !== null && claim !== "none" ? claimantUserId : null);
        const [created] = await tx
            .insert(storeEntitlements)
            .values({
                platform: observation.platform,
                store: observation.store,
                originalTransactionId: key,
                latestTransactionId: observation.latestTransactionId,
                productId: observation.productId,
                entitlementId: observation.entitlementId,
                expiresAt: observation.expiresAt,
                gracePeriodExpiresAt: observation.gracePeriodExpiresAt,
                isActive: observation.isActive,
                status: observation.status,
                autoRenewing: observation.autoRenewing,
                revokedAt: observation.revokedAt,
                isSandbox: observation.isSandbox,
                rcAppUserId: observation.rcAppUserId,
                lastVerifiedAt: observation.observedAt,
                lastVerifiedSource: observation.source,
                ownerUserId,
                ownerClaimedAt: ownerUserId ? now : null,
                purchasedAt: observation.purchasedAt,
                cancelledAt: observation.cancelledAt,
                lastSeenAt: now,
            })
            .onConflictDoNothing()
            .returning();
        if (created) return { outcome: "created", row: created };

        // Lost a race on the unique key (the advisory lock covers the ids, not a different key): look again.
        if (attempt < 2) return applyObservation(tx, observation, options, attempt + 1);
        return { outcome: "ignored", reason: "unknown_purchase" };
    }

    const ownedByClaimant = claimantUserId ? matches.find((row) => row.ownerUserId === claimantUserId) : undefined;
    const ownedByOther = matches.find((row) => row.ownerUserId !== null && row.ownerUserId !== claimantUserId);
    const target = ownedByClaimant ?? ownedByOther ?? matches[0]!;

    // A signed-in account asking for access to a purchase another account owns: refuse, change nothing.
    if (claimantUserId !== null && !ownedByClaimant && ownedByOther && !terminal) {
        return { outcome: "conflict", row: ownedByOther, ownerUserId: ownedByOther.ownerUserId! };
    }

    // A late or replayed observation must not overwrite newer verified state.
    if (target.lastVerifiedAt && observation.observedAt.getTime() < target.lastVerifiedAt.getTime()) {
        return { outcome: "stale", row: target };
    }

    const claims =
        !terminal &&
        claimantUserId !== null &&
        target.ownerUserId === null &&
        claim === "any_unowned";

    const sameAccount = target.ownerUserId === null || target.ownerUserId === claimantUserId;
    const [updated] = await tx
        .update(storeEntitlements)
        .set({
            platform: observation.platform,
            entitlementId: observation.entitlementId,
            latestTransactionId: observation.latestTransactionId ?? target.latestTransactionId,
            productId: observation.productId ?? target.productId,
            expiresAt: observation.expiresAt ?? target.expiresAt,
            gracePeriodExpiresAt: observation.gracePeriodExpiresAt,
            isActive: observation.isActive,
            status: observation.status,
            autoRenewing: observation.autoRenewing,
            revokedAt: observation.revokedAt,
            isSandbox: observation.isSandbox,
            rcAppUserId: sameAccount ? observation.rcAppUserId : target.rcAppUserId,
            lastVerifiedAt: observation.observedAt,
            lastVerifiedSource: observation.source,
            // The first purchase date is learned once and kept; a renewal event never moves it.
            purchasedAt: observation.purchasedAt ?? target.purchasedAt,
            // Turning auto-renew back on clears the cancellation; an end of access keeps the date it was cancelled.
            cancelledAt:
                observation.status === "active" || observation.status === "trialing"
                    ? null
                    : (observation.cancelledAt ?? target.cancelledAt),
            lastSeenAt: now,
            updatedAt: now,
            ...(claims ? { ownerUserId: claimantUserId, ownerClaimedAt: now } : {}),
        })
        .where(eq(storeEntitlements.id, target.id))
        .returning();

    return { outcome: claims ? "claimed" : "updated", row: updated! };
}

/**
 * Keeps the per-user RevenueCat snapshot (revenuecat_subscriptions: one row per user) in step with the ledger. Only
 * the ledger decides access; this row is the older summary other code (account deletion checks, reports) reads.
 */
export async function mirrorRevenuecatSubscription(
    tx: LedgerExecutor,
    row: SelectStoreEntitlement,
    source: "revenuecat_webhook" | "revenuecat_api",
    now = new Date()
): Promise<void> {
    if (!row.ownerUserId) return;
    const values = {
        userId: row.ownerUserId,
        appUserId: row.ownerUserId,
        platform: row.platform,
        entitlementId: row.entitlementId ?? "pro",
        isActive: hasStoreAccess(row, now),
        autoRenewing: row.autoRenewing,
        expiresAt: row.expiresAt,
        productId: row.productId,
        transactionId: row.latestTransactionId,
        originalTransactionId: row.originalTransactionId,
        lastSource: source,
        lastSyncedAt: now,
    };
    await tx
        .insert(revenuecatSubscriptions)
        .values(values)
        .onConflictDoUpdate({
            target: revenuecatSubscriptions.userId,
            set: { ...values, updatedAt: now },
            // An ended purchase may refresh its own summary, but must not replace the summary of a purchase that is
            // currently granting access (the user may have bought again).
            setWhere: values.isActive
                ? undefined
                : eq(revenuecatSubscriptions.originalTransactionId, row.originalTransactionId),
        });
}
