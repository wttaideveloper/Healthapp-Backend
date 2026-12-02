import type { SubscriptionDto, TransactionDto } from "./billing.query";

/**
 * CSV for the filtered subscription and transaction records.
 *
 * Built on the server from the same filter the screen uses, so the file holds every matching row, not just the page that
 * is showing. Two rules matter to whoever opens it:
 *  - A cell that starts with = + - @ (or a tab / carriage return) is read as a FORMULA by Excel, Sheets and Numbers. A
 *    name or an id that someone controls must not be able to run one, so such text is prefixed with a quote.
 *  - A figure the provider never reported reads "Unavailable", not blank and not 0, so a spreadsheet cannot imply a
 *    measurement that was never taken.
 */

export type CsvCell = string | number | boolean | null | undefined;

export const UNAVAILABLE = "Unavailable";

const NUMERIC = /^-?\d+(\.\d+)?$/;

function neutralizeFormula(value: string): string {
    return /^[=+\-@\t\r]/.test(value) && !NUMERIC.test(value) ? `'${value}` : value;
}

export function escapeCsvCell(value: CsvCell): string {
    if (value === null || value === undefined) return "";
    if (typeof value === "boolean") return value ? "true" : "false";
    if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";

    const safe = neutralizeFormula(value);
    return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function csvLine(cells: CsvCell[]): string {
    return cells.map(escapeCsvCell).join(",");
}

const orUnavailable = (value: string | null | undefined): string => (value === null || value === undefined || value === "" ? UNAVAILABLE : value);

export const SUBSCRIPTION_CSV_HEADERS = [
    "Provider",
    "Subscription ID",
    "User ID",
    "User name",
    "User email",
    "Product",
    "Entitlement",
    "Platform",
    "Status",
    "Provider status",
    "Has access",
    "Auto-renewing",
    "Purchase date",
    "Renewal / expiration date",
    "Cancelled date",
    "Price",
    "Currency",
    "Provider customer ID",
    "Provider subscription ID",
    "Sandbox / test",
    "Last synced",
    "Last sync source",
];

export function subscriptionCsvRow(item: SubscriptionDto): CsvCell[] {
    return [
        item.provider,
        item.id,
        item.user?.id ?? "Unmatched",
        item.user?.name ?? "",
        item.user?.email ?? "",
        item.productId ?? "",
        item.entitlementId ?? "",
        item.platform,
        item.status,
        item.providerStatus ?? "",
        item.hasAccess,
        item.autoRenewing,
        orUnavailable(item.purchasedAt),
        orUnavailable(item.expiresAt),
        item.cancelledAt ?? "",
        orUnavailable(item.price),
        item.price === null ? UNAVAILABLE : (item.currency ?? UNAVAILABLE),
        item.providerCustomerId ?? "",
        item.providerSubscriptionId ?? "",
        item.isSandbox,
        item.lastSyncedAt ?? "",
        item.lastSyncSource ?? "",
    ];
}

export const TRANSACTION_CSV_HEADERS = [
    "Provider",
    "Transaction ID",
    "Type",
    "Status",
    "User ID",
    "User name",
    "User email",
    "Product",
    "Platform",
    "Amount (gross)",
    "Currency",
    "Amount (USD, provider-reported)",
    "Provider-reported proceeds (USD)",
    "Refund amount",
    "Refund date",
    "Refund reason",
    "Refunds transaction",
    "Transaction date",
    "Provider customer ID",
    "Provider subscription ID",
    "Sandbox / test",
    "Recorded from",
];

export function transactionCsvRow(item: TransactionDto): CsvCell[] {
    const isRefund = item.kind === "refund";
    return [
        item.provider,
        item.transactionId,
        item.kind,
        item.status,
        item.user?.id ?? "Unmatched",
        item.user?.name ?? "",
        item.user?.email ?? "",
        item.productId ?? "",
        item.platform ?? "",
        // A refund row moves no gross money: its amount is in the refund columns.
        isRefund ? "" : orUnavailable(item.amount),
        isRefund ? (item.refund?.amount === null || item.refund === null ? UNAVAILABLE : (item.currency ?? UNAVAILABLE)) : item.amount === null ? UNAVAILABLE : (item.currency ?? UNAVAILABLE),
        orUnavailable(item.amountUsd),
        isRefund ? "" : orUnavailable(item.proceedsUsd),
        isRefund ? orUnavailable(item.refund?.amount) : "",
        isRefund ? orUnavailable(item.refund?.refundedAt) : "",
        item.refund?.reason ?? "",
        item.refund?.ofTransaction ?? "",
        orUnavailable(item.occurredAt),
        item.providerCustomerId ?? "",
        item.providerSubscriptionId ?? "",
        item.isSandbox,
        item.source,
    ];
}

/** The most rows one export will contain. A bigger result is refused with a clear message instead of cut off silently. */
export const MAX_EXPORT_ROWS = 50_000;

export function csvFilename(kind: "subscriptions" | "transactions", now: Date = new Date()): string {
    const stamp = now.toISOString().slice(0, 10);
    return `healthage-${kind}-${stamp}.csv`;
}
