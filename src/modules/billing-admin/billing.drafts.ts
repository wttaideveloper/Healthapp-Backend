import type { PurchaseObservation } from "@modules/revenuecat/revenuecat.model";
import { parseDate } from "@modules/revenuecat/revenuecat.model";
import type { RevenueCatWebhookEvent } from "@modules/revenuecat/revenuecat.webhook";
import { decimalString, minorToMajor, normalizeCurrency } from "./billing.money";
import type { TransactionDraft } from "./billing.transactions";

/**
 * Turns what a provider reported into transaction rows. Pure: no database, no clock, no network.
 *
 * Rule for every field: take what the provider said, or leave it null. Nothing is estimated, converted or inferred, so
 * the console can show "Unavailable" for exactly the figures the provider never gave us.
 */

/* ------------------------------------------------------------------------------------------------------------- */
/* RevenueCat webhook events                                                                                      */
/* ------------------------------------------------------------------------------------------------------------- */

export type RevenueCatEventContext = {
    userId: string | null;
    storeEntitlementId: string | null;
    platform: string;
    isSandbox: boolean;
    observedAt: Date;
    originalTransactionId: string | null;
};

export type EventTransaction =
    | { kind: "record"; draft: TransactionDraft }
    /** REFUND_REVERSED: the refund row stays on record, marked reversed. */
    | { kind: "reverse"; refundKey: string; observedAt: Date };

export function revenueCatEventTransaction(event: RevenueCatWebhookEvent, ctx: RevenueCatEventContext): EventTransaction | null {
    const transactionId = (event.transaction_id ?? event.original_transaction_id ?? "").trim();
    if (!transactionId) return null;

    const currency = normalizeCurrency(event.currency);
    const local = typeof event.price_in_purchased_currency === "number" ? event.price_in_purchased_currency : null;
    const usd = typeof event.price === "number" ? event.price : null;

    const base = {
        provider: "revenuecat",
        providerTransactionId: transactionId,
        userId: ctx.userId,
        providerCustomerId: event.app_user_id ?? null,
        providerSubscriptionId: ctx.originalTransactionId ?? event.original_transaction_id ?? null,
        storeEntitlementId: ctx.storeEntitlementId,
        productId: event.product_id ?? null,
        platform: ctx.platform,
        isSandbox: ctx.isSandbox,
        source: "webhook",
        observedAt: ctx.observedAt,
        sourceEventId: event.id,
    } as const;

    switch (event.type) {
        case "INITIAL_PURCHASE":
        case "RENEWAL": {
            const free = local === 0 || usd === 0;
            const kind =
                event.type === "RENEWAL"
                    ? "renewal"
                    : String(event.period_type ?? "").toUpperCase() === "TRIAL" || free
                      ? "trial_start"
                      : "initial_purchase";
            // Proceeds only when RevenueCat reports a take-home share; never worked out from an assumed commission.
            const takehome = event.takehome_percentage;
            const proceeds = usd !== null && usd > 0 && typeof takehome === "number" && takehome > 0 && takehome <= 1 ? usd * takehome : null;
            return {
                kind: "record",
                draft: {
                    ...base,
                    dedupeKey: `payment:${transactionId}`,
                    kind,
                    amount: decimalString(local),
                    currency,
                    amountUsd: decimalString(usd),
                    taxPercentage: decimalString(event.tax_percentage),
                    commissionPercentage: decimalString(event.commission_percentage),
                    proceedsUsd: decimalString(proceeds),
                    occurredAt: parseDate(event.purchased_at_ms) ?? new Date(event.event_timestamp_ms),
                    expiresAt: parseDate(event.expiration_at_ms),
                },
            };
        }

        case "CANCELLATION": {
            // A refund arrives as a cancellation with this reason; a voluntary cancellation moves no money.
            if (event.cancel_reason !== "CUSTOMER_SUPPORT") return null;
            return {
                kind: "record",
                draft: {
                    ...base,
                    dedupeKey: `refund:${transactionId}`,
                    kind: "refund",
                    // RevenueCat reports a refund as a negative price; the refund row holds the amount as a positive figure.
                    amount: null,
                    currency,
                    amountUsd: decimalString(usd === null ? null : Math.abs(usd)),
                    refundAmount: decimalString(local === null ? null : Math.abs(local)),
                    refundedAt: ctx.observedAt,
                    refundReason: "CUSTOMER_SUPPORT",
                    refundOfKey: `payment:${transactionId}`,
                    occurredAt: ctx.observedAt,
                },
            };
        }

        case "REFUND_REVERSED":
            return { kind: "reverse", refundKey: `refund:${transactionId}`, observedAt: ctx.observedAt };

        default:
            return null;
    }
}

/* ------------------------------------------------------------------------------------------------------------- */
/* RevenueCat API reads (the user's sync, the administrator's backfill)                                           */
/* ------------------------------------------------------------------------------------------------------------- */

/**
 * The newest payment of a purchase chain, as the RevenueCat REST API describes it. The v1 API gives the dates and the
 * store transaction id but NOT the price, so these rows have no amount: they exist so the purchase is on record, and the
 * webhook (or a later report of the same transaction) fills the money in.
 */
export function revenueCatObservationTransactions(
    observation: PurchaseObservation,
    row: { id: string; ownerUserId: string | null; originalTransactionId: string },
    source: "api_sync" | "api_backfill"
): TransactionDraft[] {
    const transactionId = observation.latestTransactionId ?? observation.transactionIds[0];
    const occurredAt = observation.latestPurchaseAt;
    if (!transactionId || !occurredAt) return [];

    const startedChain =
        observation.purchasedAt !== null && Math.abs(observation.purchasedAt.getTime() - occurredAt.getTime()) < 60_000;

    const base = {
        provider: "revenuecat",
        providerTransactionId: transactionId,
        userId: row.ownerUserId,
        providerCustomerId: observation.rcAppUserId,
        providerSubscriptionId: row.originalTransactionId,
        storeEntitlementId: row.id,
        productId: observation.productId,
        platform: observation.platform,
        isSandbox: observation.isSandbox,
        source,
        observedAt: observation.observedAt,
    } as const;

    const drafts: TransactionDraft[] = [
        {
            ...base,
            dedupeKey: `payment:${transactionId}`,
            kind: startedChain ? (observation.status === "trialing" ? "trial_start" : "initial_purchase") : "renewal",
            occurredAt,
            expiresAt: observation.expiresAt,
        },
    ];

    if (observation.status === "refunded" && observation.revokedAt) {
        drafts.push({
            ...base,
            dedupeKey: `refund:${transactionId}`,
            kind: "refund",
            refundedAt: observation.revokedAt,
            refundOfKey: `payment:${transactionId}`,
            occurredAt: observation.revokedAt,
        });
    }
    return drafts;
}

/* ------------------------------------------------------------------------------------------------------------- */
/* Stripe                                                                                                         */
/* ------------------------------------------------------------------------------------------------------------- */

type Loose = Record<string, any>;

const asString = (value: unknown): string | null =>
    typeof value === "string" && value !== "" ? value : value && typeof (value as Loose).id === "string" ? (value as Loose).id : null;

const fromSeconds = (value: unknown): Date | null => (typeof value === "number" && Number.isFinite(value) ? new Date(value * 1000) : null);

/** A paid Stripe invoice: a payment of the subscription. */
export function stripeInvoiceTransaction(
    invoiceInput: unknown,
    ctx: { userId: string | null; observedAt: Date }
): TransactionDraft | null {
    const invoice = invoiceInput as Loose;
    const invoiceId = asString(invoice?.id);
    if (!invoiceId || typeof invoice.amount_paid !== "number") return null;

    const currency = normalizeCurrency(invoice.currency);
    const line = invoice.lines?.data?.[0] as Loose | undefined;
    const subscriptionId = asString(invoice.parent?.subscription_details?.subscription) ?? asString(invoice.subscription);
    const priceId = asString(line?.pricing?.price_details?.price) ?? asString(line?.price);

    const kind =
        invoice.billing_reason === "subscription_create" ? (invoice.amount_paid === 0 ? "trial_start" : "initial_purchase") : "renewal";

    return {
        provider: "stripe",
        providerTransactionId: invoiceId,
        dedupeKey: `payment:${invoiceId}`,
        kind,
        userId: ctx.userId,
        providerCustomerId: asString(invoice.customer),
        providerSubscriptionId: subscriptionId,
        productId: priceId,
        platform: "web_desktop",
        isSandbox: invoice.livemode === false,
        // Stripe's invoice gives the amount charged. Fees and net proceeds live on the balance transaction, which is not
        // fetched: proceeds stay null ("Unavailable") instead of being guessed.
        amount: minorToMajor(invoice.amount_paid, currency),
        currency,
        occurredAt: fromSeconds(invoice.status_transitions?.paid_at) ?? fromSeconds(invoice.created) ?? ctx.observedAt,
        expiresAt: fromSeconds(line?.period?.end),
        source: "webhook",
        observedAt: ctx.observedAt,
    };
}

/** A refunded Stripe charge (full or partial). `amount_refunded` is cumulative, so a later partial refund updates the row. */
export function stripeRefundTransaction(
    chargeInput: unknown,
    ctx: { userId: string | null; observedAt: Date; invoiceId: string | null; subscriptionId: string | null }
): TransactionDraft | null {
    const charge = chargeInput as Loose;
    const chargeId = asString(charge?.id);
    if (!chargeId || typeof charge.amount_refunded !== "number") return null;

    const currency = normalizeCurrency(charge.currency);
    const firstRefund = charge.refunds?.data?.[0] as Loose | undefined;
    return {
        provider: "stripe",
        providerTransactionId: chargeId,
        dedupeKey: `refund:${chargeId}`,
        kind: "refund",
        userId: ctx.userId,
        providerCustomerId: asString(charge.customer),
        providerSubscriptionId: ctx.subscriptionId,
        platform: "web_desktop",
        isSandbox: charge.livemode === false,
        currency,
        refundAmount: minorToMajor(charge.amount_refunded, currency),
        refundedAt: ctx.observedAt,
        refundReason: typeof firstRefund?.reason === "string" ? firstRefund.reason : null,
        refundOfKey: ctx.invoiceId ? `payment:${ctx.invoiceId}` : null,
        occurredAt: ctx.observedAt,
        source: "webhook",
        observedAt: ctx.observedAt,
    };
}
