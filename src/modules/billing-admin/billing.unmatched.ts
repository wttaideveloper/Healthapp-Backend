import { sql } from "drizzle-orm";

import { rcUnmatchedCustomers } from "@db/schema";
import type { LedgerExecutor } from "@modules/revenuecat/revenuecat.ledger";
import { isAnonymousAppUserId, isUserIdShaped } from "@modules/revenuecat/revenuecat.model";

/**
 * RevenueCat customers that cannot be tied to a HealthAge account, kept for an administrator to review.
 *
 * Nothing here assigns a purchase to an account and nothing is ever deleted: a record is only ever added or its counters
 * moved. Matching a purchase to a person is a decision for the signed-in customer (Restore Purchases) or for support.
 */

export type UnmatchedReason = "anonymous_id" | "unknown_account" | "anonymous_origin";

/**
 * Why a RevenueCat customer has no HealthAge account:
 *   anonymous_id      RevenueCat's own anonymous id: the purchase was made while signed out;
 *   unknown_account   the id looks like an account id, but no such account exists (deleted, or never created);
 *   anonymous_origin  an existing account's id, but the customer was first seen under an anonymous id, so the purchase is
 *                     not attached without the person's own Restore.
 */
export function unmatchedReasonFor(appUserId: string, accountExists: boolean): UnmatchedReason {
    if (isAnonymousAppUserId(appUserId) || !isUserIdShaped(appUserId)) return "anonymous_id";
    return accountExists ? "anonymous_origin" : "unknown_account";
}

export async function recordUnmatchedCustomer(
    tx: LedgerExecutor,
    input: {
        rcAppUserId: string;
        reason: UnmatchedReason;
        source: "webhook" | "backfill";
        productId: string | null;
        storeEntitlementId: string | null;
    }
): Promise<{ created: boolean }> {
    const t = rcUnmatchedCustomers;
    const [row] = await tx
        .insert(t)
        .values({
            rcAppUserId: input.rcAppUserId,
            reason: input.reason,
            source: input.source,
            productId: input.productId,
            storeEntitlementId: input.storeEntitlementId,
        })
        .onConflictDoUpdate({
            target: t.rcAppUserId,
            set: {
                // Only a new webhook event is a new sighting. Re-running a backfill must not inflate the count.
                eventsCount: input.source === "webhook" ? sql`${t.eventsCount} + 1` : sql`${t.eventsCount}`,
                lastSeenAt: sql`now()`,
                productId: sql`COALESCE(${t.productId}, excluded.product_id)`,
                storeEntitlementId: sql`COALESCE(${t.storeEntitlementId}, excluded.store_entitlement_id)`,
                updatedAt: sql`now()`,
            },
        })
        .returning({ created: sql<boolean>`(xmax = 0)` });
    return { created: Boolean(row?.created) };
}
