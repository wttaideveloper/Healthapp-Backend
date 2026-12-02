import { desc, eq, sql } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";

import type { DB } from "@db/index";
import { rcBackfillRuns, rcUnmatchedCustomers, type SelectRcBackfillRun } from "@db/schema";
import { revenueCatObservationTransactions } from "@modules/billing-admin/billing.drafts";
import { recordTransaction } from "@modules/billing-admin/billing.transactions";
import { recordUnmatchedCustomer, unmatchedReasonFor } from "@modules/billing-admin/billing.unmatched";
import { RevenueCatUnavailableError, type RevenueCatVerifier } from "./revenuecat.api";
import { applyObservation, mirrorRevenuecatSubscription, type LedgerExecutor } from "./revenuecat.ledger";
import { isUserIdShaped } from "./revenuecat.model";
import { claimModeFor } from "./revenuecat.sync";

/**
 * Historical RevenueCat backfill (administrator-triggered).
 *
 * WHAT THE REVENUECAT API CAN AND CANNOT GIVE US. The backend's key is a V1 secret key, and V1 has exactly one way to
 * read a customer: GET /v1/subscribers/{app_user_id}. There is no "list every customer" and no per-transaction history
 * with prices. So this backfill:
 *   - asks about HealthAge accounts one by one (the RevenueCat App User ID is the HealthAge user id), never about customers
 *     it cannot name; purchases by customers who never had an account id RevenueCat knows are therefore not discoverable
 *     here, only through the webhook events that were recorded, which feed the unmatched list;
 *   - gets the newest payment of each purchase chain (a date and a transaction id, no price), not every past renewal;
 *   - cannot recover amounts: those come from webhooks, and stay "Unavailable" where no webhook was ever received.
 *
 * SAFETY. It reuses the ledger's rules, so it can only add or update, never delete or reassign:
 *   - an API read is stamped with RevenueCat's own clock and cannot overwrite newer state a webhook already recorded;
 *   - a purchase owned by another account is left alone, and one with anonymous origin is recorded WITHOUT an owner and
 *     put on the unmatched list: nothing is attached to an account on a guess;
 *   - every write is an upsert on a unique key, so running it again changes nothing that is already there.
 */

export type BackfillScope = "known_users" | "all_users";

/** A run that has shown no progress for this long is treated as abandoned (the process died) and no longer blocks a new one. */
export const STALE_RUN_MS = 30 * 60 * 1000;

export type BackfillDeps = {
    db: DB;
    log: FastifyBaseLogger;
    verifier: RevenueCatVerifier;
    sleep?: (ms: number) => Promise<void>;
    /** How many customers are read at once. Kept small: the API is rate limited. */
    concurrency?: number;
    now?: () => Date;
    maxRateLimitRetries?: number;
};

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const rowsOf = (result: unknown): Array<Record<string, any>> => ((result as { rows?: Array<Record<string, any>> }).rows ?? []);

/* ------------------------------------------------------------------------------------------------------------- */
/* Run bookkeeping                                                                                                */
/* ------------------------------------------------------------------------------------------------------------- */

export async function abandonStaleRuns(executor: LedgerExecutor, now: Date = new Date()): Promise<void> {
    await executor.execute(sql`
        UPDATE rc_backfill_runs
        SET status = 'failed', finished_at = ${now}, updated_at = ${now},
            last_error = 'Abandoned: the run stopped reporting progress (the server may have restarted).'
        WHERE status = 'running' AND heartbeat_at < ${new Date(now.getTime() - STALE_RUN_MS)}`);
}

/**
 * Creates the run row, or returns the run that is already in progress. At most one run exists in `running` at a time:
 * the database enforces it (partial unique index), so two administrators clicking at once cannot start two.
 */
export async function createBackfillRun(
    executor: LedgerExecutor,
    input: { scope: BackfillScope; actor: { id?: string | null; email?: string | null } | null },
    now: Date = new Date()
): Promise<{ created: true; run: SelectRcBackfillRun } | { created: false; running: SelectRcBackfillRun | null }> {
    await abandonStaleRuns(executor, now);
    const [run] = await executor
        .insert(rcBackfillRuns)
        .values({
            status: "running",
            scope: input.scope,
            triggeredByUserId: input.actor?.id ?? null,
            triggeredByEmail: input.actor?.email ?? null,
            startedAt: now,
            heartbeatAt: now,
        })
        .onConflictDoNothing()
        .returning();
    if (run) return { created: true, run };

    const [running] = await executor.select().from(rcBackfillRuns).where(eq(rcBackfillRuns.status, "running")).limit(1);
    return { created: false, running: running ?? null };
}

export async function getBackfillStatus(db: DB) {
    const recent = await db.select().from(rcBackfillRuns).orderBy(desc(rcBackfillRuns.startedAt)).limit(8);
    const running = recent.find((run) => run.status === "running") ?? null;
    const lastSuccessful = recent.find((run) => run.status === "completed" || run.status === "partial") ?? null;
    const [counts] = rowsOf(
        await db.execute(sql`
            SELECT count(*)::int AS total, count(*) FILTER (WHERE status = 'open')::int AS open FROM rc_unmatched_customers`)
    );
    return {
        running,
        latest: recent[0] ?? null,
        lastSuccessful,
        recent,
        unmatched: { open: Number(counts?.open ?? 0), total: Number(counts?.total ?? 0) },
    };
}

/* ------------------------------------------------------------------------------------------------------------- */
/* Candidates                                                                                                     */
/* ------------------------------------------------------------------------------------------------------------- */

/**
 * known_users: HealthAge accounts RevenueCat has already been mentioned for (they own a purchase, have a RevenueCat
 *              summary or a recorded RevenueCat event or transaction, or their id appears as the customer in a recorded
 *              event). Reading them creates nothing in RevenueCat.
 * all_users:   every account. For an account RevenueCat has never heard of, the V1 read CREATES an empty customer, so this
 *              is opt-in.
 */
export async function listBackfillCandidates(db: DB, scope: BackfillScope): Promise<string[]> {
    const result =
        scope === "all_users"
            ? await db.execute(sql`SELECT u.id FROM users u ORDER BY u.created_at`)
            : await db.execute(sql`
                SELECT u.id FROM users u
                WHERE EXISTS (SELECT 1 FROM store_entitlements se WHERE se.owner_user_id = u.id)
                   OR EXISTS (SELECT 1 FROM revenuecat_subscriptions rs WHERE rs.user_id = u.id)
                   OR EXISTS (SELECT 1 FROM billing_events be WHERE be.provider = 'revenuecat' AND be.user_id = u.id)
                   OR EXISTS (SELECT 1 FROM billing_transactions bt WHERE bt.provider = 'revenuecat' AND bt.user_id = u.id)
                   OR EXISTS (SELECT 1 FROM billing_events be WHERE be.provider = 'revenuecat'
                              AND (be.payload_json ->> 'app_user_id' = u.id::text OR be.payload_json ->> 'original_app_user_id' = u.id::text))
                ORDER BY u.created_at`);
    return rowsOf(result).map((row) => String(row.id));
}

/* ------------------------------------------------------------------------------------------------------------- */
/* The run                                                                                                        */
/* ------------------------------------------------------------------------------------------------------------- */

type Counters = {
    usersConsidered: number;
    customersFetched: number;
    subscriptionsApplied: number;
    transactionsRecorded: number;
    unmatchedRecorded: number;
    errorCount: number;
};

class BackfillAborted extends Error {
    constructor(readonly reason: string) {
        super(reason);
    }
}

export async function executeBackfill(deps: BackfillDeps, runId: string, scope: BackfillScope): Promise<SelectRcBackfillRun> {
    const { db, log, verifier } = deps;
    const sleep = deps.sleep ?? defaultSleep;
    const now = deps.now ?? (() => new Date());
    const concurrency = Math.max(1, deps.concurrency ?? 3);
    const maxRetries = deps.maxRateLimitRetries ?? 3;

    const counters: Counters = { usersConsidered: 0, customersFetched: 0, subscriptionsApplied: 0, transactionsRecorded: 0, unmatchedRecorded: 0, errorCount: 0 };
    let lastError: string | null = null;
    let aborted: string | null = null;

    const flush = async (extra: Partial<typeof rcBackfillRuns.$inferInsert> = {}) => {
        await db
            .update(rcBackfillRuns)
            .set({ ...counters, lastError, heartbeatAt: now(), updatedAt: now(), ...extra })
            .where(eq(rcBackfillRuns.id, runId));
    };

    try {
        const candidates = await listBackfillCandidates(db, scope);
        counters.usersConsidered = candidates.length;
        await flush();

        const processUser = async (userId: string) => {
            let verified: Awaited<ReturnType<RevenueCatVerifier["verifyCustomer"]>> | null = null;
            for (let attempt = 0; verified === null; attempt += 1) {
                try {
                    verified = await verifier.verifyCustomer(userId);
                } catch (error) {
                    if (!(error instanceof RevenueCatUnavailableError)) throw error;
                    // A wrong or missing key stops everything: every remaining request would fail the same way.
                    if (error.reason === "unauthorized" || error.reason === "not_configured") throw new BackfillAborted(error.reason);
                    if (error.reason === "rate_limited" && attempt < maxRetries) {
                        await sleep(1000 * 2 ** attempt);
                        continue;
                    }
                    counters.errorCount += 1;
                    lastError = `RevenueCat could not be read for some customers (${error.reason}).`;
                    return;
                }
            }
            counters.customersFetched += 1;
            if (verified.observations.length === 0) return;

            const claim = claimModeFor("status_check", verified.originalAppUserId, userId);
            const local = { applied: 0, transactions: 0, unmatched: 0 };
            await db.transaction(async (tx) => {
                for (const observation of verified.observations) {
                    const result = await applyObservation(tx, observation, { claimantUserId: userId, claim, now: now() });
                    // Owned by another account, or not a purchase we hold: nothing to record for THIS customer.
                    if (result.outcome === "conflict" || result.outcome === "ignored") continue;
                    // "stale" means a newer webhook already described this purchase: the state is kept as it was, but the
                    // payment is still real history and is recorded.
                    if (result.outcome !== "stale") local.applied += 1;
                    if (result.row.ownerUserId === userId) await mirrorRevenuecatSubscription(tx, result.row, "revenuecat_api", now());

                    for (const draft of revenueCatObservationTransactions(observation, result.row, "api_backfill")) {
                        await recordTransaction(tx, draft);
                        local.transactions += 1;
                    }

                    if (!result.row.ownerUserId) {
                        const recorded = await recordUnmatchedCustomer(tx, {
                            rcAppUserId: userId,
                            reason: unmatchedReasonFor(userId, true),
                            source: "backfill",
                            productId: observation.productId,
                            storeEntitlementId: result.row.id,
                        });
                        if (recorded.created) local.unmatched += 1;
                    }
                }
            });
            counters.subscriptionsApplied += local.applied;
            counters.transactionsRecorded += local.transactions;
            counters.unmatchedRecorded += local.unmatched;
        };

        let next = 0;
        let sinceFlush = 0;
        const worker = async () => {
            while (aborted === null) {
                const index = next;
                next += 1;
                if (index >= candidates.length) return;
                try {
                    await processUser(candidates[index]!);
                } catch (error) {
                    if (error instanceof BackfillAborted) {
                        aborted = error.reason;
                        return;
                    }
                    counters.errorCount += 1;
                    lastError = "An unexpected error stopped one customer from being processed.";
                    log.error({ err: error }, "RevenueCat backfill: customer failed");
                }
                sinceFlush += 1;
                if (sinceFlush >= 10) {
                    sinceFlush = 0;
                    await flush();
                }
            }
        };
        await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(candidates.length, 1)) }, worker));

        // Customers that cannot be tied to an account, from what is already recorded (no RevenueCat call).
        if (aborted === null) {
            counters.unmatchedRecorded += await sweepUnmatchedFromRecords(db);
            await markResolvedUnmatched(db);
        }

        const status: SelectRcBackfillRun["status"] =
            aborted !== null ? "failed" : counters.errorCount === 0 ? "completed" : counters.customersFetched > 0 ? "partial" : "failed";
        if (aborted !== null) {
            lastError =
                aborted === "unauthorized"
                    ? "RevenueCat rejected the API key. Check REVENUECAT_SECRET_API_KEY on the server."
                    : "RevenueCat verification is not configured on the server.";
        }
        await flush({ status, finishedAt: now() });
    } catch (error) {
        log.error({ err: error }, "RevenueCat backfill failed");
        lastError = "The backfill stopped because of an unexpected error. See the server log.";
        counters.errorCount += 1;
        await flush({ status: "failed", finishedAt: now() }).catch(() => undefined);
    }

    const [finished] = await db.select().from(rcBackfillRuns).where(eq(rcBackfillRuns.id, runId)).limit(1);
    return finished!;
}

/**
 * Puts customers that already sit in our own records without an account on the unmatched list: purchases in the ledger
 * with no owner, and customers of events that arrived with an id that is not an account. Database only; idempotent.
 */
export async function sweepUnmatchedFromRecords(db: DB): Promise<number> {
    const ledger = rowsOf(
        await db.execute(sql`
            SELECT id, rc_app_user_id, product_id FROM store_entitlements
            WHERE owner_user_id IS NULL AND rc_app_user_id IS NOT NULL`)
    );
    const events = rowsOf(
        await db.execute(sql`
            SELECT DISTINCT payload_json ->> 'app_user_id' AS rc_app_user_id FROM billing_events
            WHERE provider = 'revenuecat' AND status = 'orphaned' AND payload_json ->> 'app_user_id' IS NOT NULL`)
    );

    const candidateIds = [...new Set([...ledger.map((row) => String(row.rc_app_user_id)), ...events.map((row) => String(row.rc_app_user_id))])];
    const uuidIds = candidateIds.filter(isUserIdShaped);
    const existing = new Set<string>();
    if (uuidIds.length > 0) {
        const found = rowsOf(await db.execute(sql`SELECT id::text AS id FROM users WHERE id::text IN (${sql.join(uuidIds.map((id) => sql`${id}`), sql`, `)})`));
        for (const row of found) existing.add(String(row.id));
    }

    let created = 0;
    for (const row of ledger) {
        const id = String(row.rc_app_user_id);
        const result = await recordUnmatchedCustomer(db, {
            rcAppUserId: id,
            reason: unmatchedReasonFor(id, existing.has(id)),
            source: "backfill",
            productId: (row.product_id as string | null) ?? null,
            storeEntitlementId: String(row.id),
        });
        if (result.created) created += 1;
    }
    for (const row of events) {
        const id = String(row.rc_app_user_id);
        const result = await recordUnmatchedCustomer(db, {
            rcAppUserId: id,
            reason: unmatchedReasonFor(id, existing.has(id)),
            source: "backfill",
            productId: null,
            storeEntitlementId: null,
        });
        if (result.created) created += 1;
    }
    return created;
}

/** Unmatched customers whose purchase has since been attached to an account are marked matched, never deleted. */
export async function markResolvedUnmatched(db: DB): Promise<void> {
    await db.execute(sql`
        UPDATE rc_unmatched_customers c
        SET status = 'matched', resolved_user_id = se.owner_user_id, updated_at = now()
        FROM store_entitlements se
        WHERE c.store_entitlement_id = se.id AND se.owner_user_id IS NOT NULL AND c.status IN ('open', 'reviewed')`);
}
