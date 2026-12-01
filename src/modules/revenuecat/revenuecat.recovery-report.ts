/**
 * Read-only report for support: which paid purchases are not attached to any HealthAge account yet, and which
 * entitlements still rest on what the app reported before server-side verification existed.
 *
 * It only runs SELECT statements. It changes nothing, deletes nothing and assigns nothing: attaching a purchase to an
 * account is something the signed-in customer does with Restore Purchases (see docs/SUBSCRIPTION_VERIFICATION.md).
 */

export type RecoveryQuery = <T = Record<string, unknown>>(sql: string) => Promise<T[]>;

export type OrphanedPurchase = {
    id: string;
    store: string;
    productId: string | null;
    status: string;
    expiresAt: string | null;
    createdAt: string;
    /** anonymous = bought while signed out; account = RevenueCat knew an account id but it is not (yet) a HealthAge user. */
    boughtAs: "anonymous" | "account" | "unknown";
    sandbox: boolean;
};

export type UnverifiedEntitlement = {
    id: string;
    ownerUserId: string | null;
    store: string;
    status: string;
    expiresAt: string | null;
    /** An unverified record that would grant access for an implausibly long time. For a person to look at. */
    suspicious: boolean;
    reason: string | null;
};

export type RecoveryReport = {
    generatedAt: string;
    orphanedPurchases: OrphanedPurchase[];
    unverifiedEntitlements: UnverifiedEntitlement[];
    eventsLast7Days: Record<string, number>;
};

/** A yearly plan renews once; anything granting more than this far ahead was not produced by a real purchase. */
const PLAUSIBLE_MAX_DAYS_AHEAD = 400;

const iso = (value: unknown): string | null => (value ? new Date(value as string).toISOString() : null);

export async function buildRecoveryReport(query: RecoveryQuery, now: Date = new Date()): Promise<RecoveryReport> {
    const orphans = await query<Record<string, any>>(
        `SELECT id, store, product_id, status, expires_at, created_at, rc_app_user_id, is_sandbox
         FROM store_entitlements
         WHERE owner_user_id IS NULL AND is_active = true
         ORDER BY created_at`
    );
    const unverified = await query<Record<string, any>>(
        `SELECT id, owner_user_id, store, status, expires_at
         FROM store_entitlements
         WHERE owner_user_id IS NOT NULL AND is_active = true AND last_verified_at IS NULL
         ORDER BY expires_at NULLS FIRST`
    );
    const events = await query<{ status: string; total: string | number }>(
        `SELECT status, count(*) AS total FROM billing_events
         WHERE provider = 'revenuecat' AND processed_at > now() - interval '7 days'
         GROUP BY status ORDER BY status`
    );

    const limit = now.getTime() + PLAUSIBLE_MAX_DAYS_AHEAD * 24 * 60 * 60 * 1000;

    return {
        generatedAt: now.toISOString(),
        orphanedPurchases: orphans.map((row) => ({
            id: row.id,
            store: row.store,
            productId: row.product_id ?? null,
            status: row.status,
            expiresAt: iso(row.expires_at),
            createdAt: iso(row.created_at)!,
            boughtAs: String(row.rc_app_user_id ?? "").startsWith("$RCAnonymousID:")
                ? "anonymous"
                : row.rc_app_user_id
                  ? "account"
                  : "unknown",
            sandbox: Boolean(row.is_sandbox),
        })),
        unverifiedEntitlements: unverified.map((row) => {
            const expires = row.expires_at ? new Date(row.expires_at).getTime() : null;
            const reason = expires === null ? "no end date" : expires > limit ? `ends more than ${PLAUSIBLE_MAX_DAYS_AHEAD} days from now` : null;
            return {
                id: row.id,
                ownerUserId: row.owner_user_id,
                store: row.store,
                status: row.status,
                expiresAt: iso(row.expires_at),
                suspicious: reason !== null,
                reason,
            };
        }),
        eventsLast7Days: Object.fromEntries(events.map((row) => [row.status, Number(row.total)])),
    };
}
