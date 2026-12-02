/**
 * Pure model for App Store / Play Store subscriptions verified through RevenueCat.
 *
 * Nothing here touches the database, the network or the clock (callers pass `now`), so every rule can be tested on
 * its own. Two sources are turned into the same `PurchaseObservation`:
 *   - a RevenueCat webhook event (authenticated with the shared secret), and
 *   - a RevenueCat REST API read of the signed-in user's customer.
 * A client report (isActive, expiry, transaction ids, ...) is NEVER an input to this model.
 */

export type LedgerStore = "app_store" | "play_store";

/**
 * Where a purchase stands:
 *   active        paid, renews
 *   trialing      free trial, renews
 *   cancelled     auto-renew is off; access continues until the period the customer already paid for ends
 *   grace_period  a renewal payment failed but the store still grants access while it retries
 *   billing_issue a renewal payment failed; access runs until the period already paid for ends
 *   paused        the customer paused it; access continues to the end of the current period
 *   expired       ended
 *   refunded      refunded by the store: access ends immediately
 *   revoked       revoked by the store/developer: access ends immediately
 */
export const LEDGER_STATUSES = [
    "active",
    "trialing",
    "cancelled",
    "grace_period",
    "billing_issue",
    "paused",
    "expired",
    "refunded",
    "revoked",
] as const;

export type LedgerStatus = (typeof LEDGER_STATUSES)[number];

/** A purchase in one of these states is over for good: it never grants access again (until a NEWER observation). */
export const TERMINAL_STATUSES: ReadonlySet<string> = new Set(["expired", "refunded", "revoked"]);

export const isTerminalStatus = (status: string): boolean => TERMINAL_STATUSES.has(status);

export type ObservationSource = "revenuecat_webhook" | "revenuecat_api";

export type PurchaseObservation = {
    store: LedgerStore;
    /** ios | android | macos. Informational: the store is what identifies the purchase. */
    platform: string;
    /** The transaction id that identifies the purchase chain, when the source knows it (webhooks do). */
    originalTransactionId: string | null;
    /** Every id the source offers for this purchase. A ledger row matches on any of them. */
    transactionIds: string[];
    /** The newest transaction id the source knows about. */
    latestTransactionId: string | null;
    productId: string | null;
    /** The RevenueCat entitlement this purchase unlocks (REVENUECAT_ENTITLEMENT_ID). */
    entitlementId: string;
    expiresAt: Date | null;
    gracePeriodExpiresAt: Date | null;
    status: LedgerStatus;
    /** False when the purchase has ended for good (see TERMINAL_STATUSES). */
    isActive: boolean;
    autoRenewing: boolean;
    revokedAt: Date | null;
    isSandbox: boolean;
    /** When the source says this state was true: RevenueCat's clock, never the client's. Orders observations. */
    observedAt: Date;
    /** The RevenueCat App User ID the observation is about. */
    rcAppUserId: string;
    source: ObservationSource;
    /** Apply only to a purchase the ledger already knows (events for a product that is not Pro). */
    requireExistingRow: boolean;
    /** When the purchase chain began, when the source says so (an API read, or an INITIAL_PURCHASE event). Otherwise null. */
    purchasedAt: Date | null;
    /** When the newest payment in the chain was made (the date of the transaction identified by `transactionIds`). */
    latestPurchaseAt: Date | null;
    /** When auto-renew was turned off, when the source says so. */
    cancelledAt: Date | null;
};

/* ------------------------------------------------------------------------------------------------------------- */
/* Access                                                                                                         */
/* ------------------------------------------------------------------------------------------------------------- */

/**
 * After the period the customer paid for ends, a renewing, verified subscription keeps access for this long while
 * the renewal notification is still on its way (stores charge for renewal around the expiry time and RevenueCat then
 * notifies us). It is the ONLY slack in the model: an explicit EXPIRATION/refund/revocation (is_active = false) ends
 * access immediately, and a purchase that is not renewing or never verified gets none.
 */
export const RENEWAL_CONFIRMATION_GRACE_MS = 6 * 60 * 60 * 1000;

export type StoreAccessRow = {
    isActive: boolean;
    status: string;
    expiresAt: Date | null;
    gracePeriodExpiresAt: Date | null;
    autoRenewing: boolean;
    lastVerifiedAt: Date | null;
};

/** The moment the access this purchase has paid for ends (null: no end is recorded). */
export function paidThrough(row: Pick<StoreAccessRow, "expiresAt" | "gracePeriodExpiresAt">): Date | null {
    const { expiresAt, gracePeriodExpiresAt } = row;
    if (expiresAt && gracePeriodExpiresAt) {
        return gracePeriodExpiresAt.getTime() > expiresAt.getTime() ? gracePeriodExpiresAt : expiresAt;
    }
    return expiresAt ?? gracePeriodExpiresAt ?? null;
}

/** Does this ledger row grant Pro right now? */
export function hasStoreAccess(row: StoreAccessRow, now: Date): boolean {
    if (!row.isActive || isTerminalStatus(row.status)) return false;

    const until = paidThrough(row);
    // Legacy rows reported by the client without an expiry were always treated as open-ended; keep that.
    if (!until) return true;
    if (now.getTime() < until.getTime()) return true;

    const renewing = row.status === "active" || row.status === "trialing";
    return (
        renewing &&
        row.autoRenewing &&
        row.lastVerifiedAt !== null &&
        now.getTime() < until.getTime() + RENEWAL_CONFIRMATION_GRACE_MS
    );
}

/**
 * The status to show right now. A billing issue is recorded when it is detected, inside the paid period; once that
 * period has run out and the store's grace window is what keeps access open, it is a grace period.
 */
export function effectiveStatus(row: StoreAccessRow, now: Date): string {
    if (row.status === "billing_issue" && row.expiresAt && now.getTime() >= row.expiresAt.getTime() && hasStoreAccess(row, now)) {
        return "grace_period";
    }
    return row.status;
}

/* ------------------------------------------------------------------------------------------------------------- */
/* State derivation                                                                                               */
/* ------------------------------------------------------------------------------------------------------------- */

export type StateFacts = {
    expiresAt: Date | null;
    gracePeriodExpiresAt: Date | null;
    periodType: string | null;
    /** The customer turned auto-renew off (unsubscribed). */
    cancelled: boolean;
    /** A renewal payment failed. */
    billingIssue: boolean;
    paused: boolean;
    /** The store refunded the purchase. */
    refundedAt: Date | null;
    /** Ended by the store or developer with immediate effect. */
    revokedAt: Date | null;
    /** An explicit "this ended" signal (EXPIRATION event). */
    expired: boolean;
};

export type DerivedState = {
    status: LedgerStatus;
    isActive: boolean;
    autoRenewing: boolean;
    revokedAt: Date | null;
};

/** One precedence order for both sources: refunded > revoked > expired > grace/billing > paused > cancelled > trial > active. */
export function deriveState(facts: StateFacts, now: Date): DerivedState {
    if (facts.refundedAt) {
        return { status: "refunded", isActive: false, autoRenewing: false, revokedAt: facts.refundedAt };
    }
    if (facts.revokedAt) {
        return { status: "revoked", isActive: false, autoRenewing: false, revokedAt: facts.revokedAt };
    }
    if (facts.expired) {
        return { status: "expired", isActive: false, autoRenewing: false, revokedAt: null };
    }

    const lapsed = facts.expiresAt !== null && facts.expiresAt.getTime() <= now.getTime();
    const graceOpen = facts.gracePeriodExpiresAt !== null && facts.gracePeriodExpiresAt.getTime() > now.getTime();
    if (lapsed && !graceOpen) {
        return { status: "expired", isActive: false, autoRenewing: false, revokedAt: null };
    }

    if (facts.billingIssue) {
        return {
            // Grace period = the paid period has run out and the store's grace window is what keeps access open.
            status: lapsed ? "grace_period" : "billing_issue",
            isActive: true,
            autoRenewing: true,
            revokedAt: null,
        };
    }
    if (facts.paused) {
        return { status: "paused", isActive: true, autoRenewing: false, revokedAt: null };
    }
    if (facts.cancelled) {
        return { status: "cancelled", isActive: true, autoRenewing: false, revokedAt: null };
    }
    const trial = (facts.periodType ?? "").toUpperCase() === "TRIAL";
    return { status: trial ? "trialing" : "active", isActive: true, autoRenewing: true, revokedAt: null };
}

/* ------------------------------------------------------------------------------------------------------------- */
/* Identifiers                                                                                                    */
/* ------------------------------------------------------------------------------------------------------------- */

export const ANONYMOUS_APP_USER_PREFIX = "$RCAnonymousID:";

export const isAnonymousAppUserId = (appUserId: string | null | undefined): boolean =>
    typeof appUserId === "string" && appUserId.startsWith(ANONYMOUS_APP_USER_PREFIX);

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** HealthAge account ids are UUIDs; RevenueCat anonymous ids and anything else are not accounts. */
export const isUserIdShaped = (value: unknown): value is string => typeof value === "string" && UUID_PATTERN.test(value);

export function mapRevenueCatStore(store: unknown): { store: LedgerStore; platform: string } | null {
    switch (String(store ?? "").trim().toUpperCase()) {
        case "APP_STORE":
            return { store: "app_store", platform: "ios" };
        case "MAC_APP_STORE":
            return { store: "app_store", platform: "macos" };
        case "PLAY_STORE":
            return { store: "play_store", platform: "android" };
        default:
            // Stripe-through-RevenueCat, Amazon, promotional grants, the RevenueCat test store: not sold by this app
            // and not handled here. Ignoring is the safe default: nothing unrecognised can grant Pro.
            return null;
    }
}

export function uniqueIds(values: ReadonlyArray<string | null | undefined>): string[] {
    const seen = new Set<string>();
    for (const value of values) {
        if (typeof value === "string" && value.trim() !== "") seen.add(value.trim());
    }
    return [...seen];
}

export function parseDate(value: unknown): Date | null {
    if (value === null || value === undefined || value === "") return null;
    const date = typeof value === "number" ? new Date(value) : new Date(String(value));
    return Number.isNaN(date.getTime()) ? null : date;
}
