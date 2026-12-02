import { sql } from "drizzle-orm";

import { billingTransactions, type InsertBillingTransaction } from "@db/schema";
import type { LedgerExecutor } from "@modules/revenuecat/revenuecat.ledger";

/**
 * Writing transactions.
 *
 * Three sources report the same money: provider webhooks, the user's authenticated sync, and the administrator's
 * historical backfill. They all write through recordTransaction, which makes the rules below true in the database itself
 * rather than relying on every caller to behave:
 *
 *  - ONE ROW PER TRANSACTION. (provider, dedupe_key) is unique; a second report of the same transaction merges into it.
 *  - FACTS FILL, NEVER OVERWRITE. Amount, currency, product, customer and the like are filled in when the row does not
 *    have them yet. A later report that lacks a figure never blanks it, and a different value never replaces it.
 *  - STATE FOLLOWS THE PROVIDER'S CLOCK. kind / status / refund details change only when the new observation is not
 *    older than what the row holds, and an API read never overrides what a webhook said.
 */

export type TransactionDraft = Omit<InsertBillingTransaction, "id" | "createdAt" | "updatedAt">;

export const PAYMENT_KINDS = ["initial_purchase", "renewal", "purchase"] as const;

export async function recordTransaction(tx: LedgerExecutor, draft: TransactionDraft): Promise<void> {
    const t = billingTransactions;
    const fill = (column: unknown, name: string) => sql`COALESCE(${column}, ${sql.raw(`excluded.${name}`)})`;
    // True when the incoming observation may change the row's state.
    const newer = sql`((excluded.source = 'webhook' OR ${t.source} <> 'webhook') AND excluded.observed_at >= ${t.observedAt})`;
    const follow = (column: unknown, name: string) =>
        sql`CASE WHEN ${newer} THEN ${sql.raw(`excluded.${name}`)} ELSE ${column} END`;
    const followOrKeep = (column: unknown, name: string) =>
        sql`CASE WHEN ${newer} THEN COALESCE(${sql.raw(`excluded.${name}`)}, ${column}) ELSE ${column} END`;

    await tx
        .insert(t)
        .values({ status: "completed", ...draft })
        .onConflictDoUpdate({
            target: [t.provider, t.dedupeKey],
            set: {
                userId: fill(t.userId, "user_id"),
                providerCustomerId: fill(t.providerCustomerId, "provider_customer_id"),
                providerSubscriptionId: fill(t.providerSubscriptionId, "provider_subscription_id"),
                storeEntitlementId: fill(t.storeEntitlementId, "store_entitlement_id"),
                productId: fill(t.productId, "product_id"),
                platform: fill(t.platform, "platform"),
                // The amount and its currency travel together: a currency is only taken when the amount is.
                currency: sql`CASE WHEN ${t.amount} IS NULL THEN COALESCE(excluded.currency, ${t.currency}) ELSE ${t.currency} END`,
                amount: fill(t.amount, "amount"),
                amountUsd: fill(t.amountUsd, "amount_usd"),
                taxPercentage: fill(t.taxPercentage, "tax_percentage"),
                commissionPercentage: fill(t.commissionPercentage, "commission_percentage"),
                proceedsUsd: fill(t.proceedsUsd, "proceeds_usd"),
                kind: follow(t.kind, "kind"),
                status: follow(t.status, "status"),
                refundAmount: followOrKeep(t.refundAmount, "refund_amount"),
                refundedAt: followOrKeep(t.refundedAt, "refunded_at"),
                refundReason: followOrKeep(t.refundReason, "refund_reason"),
                refundOfKey: fill(t.refundOfKey, "refund_of_key"),
                expiresAt: followOrKeep(t.expiresAt, "expires_at"),
                // A webhook knows the exact moment; a row first created from an API read takes it.
                occurredAt: sql`CASE WHEN ${t.source} <> 'webhook' AND excluded.source = 'webhook' THEN excluded.occurred_at ELSE ${t.occurredAt} END`,
                source: sql`CASE WHEN excluded.source = 'webhook' THEN 'webhook' ELSE ${t.source} END`,
                sourceEventId: sql`CASE WHEN excluded.source = 'webhook' THEN COALESCE(excluded.source_event_id, ${t.sourceEventId}) ELSE ${t.sourceEventId} END`,
                observedAt: sql`GREATEST(${t.observedAt}, excluded.observed_at)`,
                updatedAt: sql`now()`,
            },
        });

    // A refund row marks the payment it refunds; a payment that arrives after its refund picks the refund up.
    await syncPaymentRefundStatus(
        tx,
        draft.provider,
        draft.kind === "refund" ? (draft.refundOfKey ?? null) : draft.dedupeKey
    );
}

/**
 * The payment row says "refunded" exactly when a refund row that has not been reversed points at it. Idempotent, and
 * correct whichever of the two arrived first.
 */
export async function syncPaymentRefundStatus(tx: LedgerExecutor, provider: string, paymentKey: string | null): Promise<void> {
    if (!paymentKey) return;
    await tx.execute(sql`
        UPDATE billing_transactions AS p
        SET status = CASE WHEN EXISTS (
                SELECT 1 FROM billing_transactions r
                WHERE r.provider = p.provider AND r.kind = 'refund' AND r.refund_of_key = p.dedupe_key AND r.status = 'completed'
            ) THEN 'refunded' ELSE 'completed' END,
            updated_at = now()
        WHERE p.provider = ${provider} AND p.dedupe_key = ${paymentKey} AND p.kind <> 'refund'
    `);
}

/** A reversed refund (RevenueCat REFUND_REVERSED): the refund row stays on record, marked reversed. */
export async function reverseRefund(
    tx: LedgerExecutor,
    provider: string,
    refundKey: string,
    observedAt: Date
): Promise<void> {
    const reversed = await tx.execute(sql`
        UPDATE billing_transactions
        SET status = 'reversed', observed_at = GREATEST(observed_at, ${observedAt}), updated_at = now()
        WHERE provider = ${provider} AND dedupe_key = ${refundKey} AND kind = 'refund' AND observed_at <= ${observedAt}
        RETURNING refund_of_key
    `);
    const rows = (reversed as unknown as { rows?: Array<{ refund_of_key: string | null }> }).rows ?? [];
    for (const row of rows) await syncPaymentRefundStatus(tx, provider, row.refund_of_key);
}
