import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    csvFilename,
    csvLine,
    escapeCsvCell,
    MAX_EXPORT_ROWS,
    SUBSCRIPTION_CSV_HEADERS,
    subscriptionCsvRow,
    TRANSACTION_CSV_HEADERS,
    transactionCsvRow,
    UNAVAILABLE,
} from "./billing.csv";
import type { SubscriptionDto, TransactionDto } from "./billing.query";

const subscription = (overrides: Partial<SubscriptionDto> = {}): SubscriptionDto =>
    ({
        id: "sub-1",
        provider: "revenuecat",
        user: { id: "u-1", name: "Alice", email: "alice@example.com" },
        productId: "healthage_pro_annual",
        entitlementId: "pro",
        platform: "ios",
        status: "active",
        providerStatus: "active",
        hasAccess: true,
        autoRenewing: true,
        purchasedAt: "2026-01-01T00:00:00.000Z",
        expiresAt: "2027-01-01T00:00:00.000Z",
        cancelledAt: null,
        price: "49.99",
        currency: "USD",
        providerCustomerId: "u-1",
        providerSubscriptionId: "tx-1",
        isSandbox: false,
        lastSyncedAt: "2026-02-01T00:00:00.000Z",
        lastSyncSource: "webhook",
        ...overrides,
    }) as SubscriptionDto;

const transaction = (overrides: Partial<TransactionDto> = {}): TransactionDto =>
    ({
        id: "t-1",
        provider: "revenuecat",
        transactionId: "tx-1",
        kind: "initial_purchase",
        status: "completed",
        user: { id: "u-1", name: "Alice", email: "alice@example.com" },
        productId: "healthage_pro_annual",
        platform: "ios",
        amount: "49.99",
        currency: "USD",
        amountUsd: "49.99",
        proceedsUsd: null,
        refund: null,
        occurredAt: "2026-01-01T00:00:00.000Z",
        providerCustomerId: "u-1",
        providerSubscriptionId: "tx-1",
        isSandbox: false,
        source: "webhook",
        ...overrides,
    }) as TransactionDto;

describe("CSV cells", () => {
    it("quotes what needs quoting and doubles embedded quotes", () => {
        assert.equal(escapeCsvCell("plain"), "plain");
        assert.equal(escapeCsvCell("a,b"), '"a,b"');
        assert.equal(escapeCsvCell('say "hi"'), '"say ""hi"""');
        assert.equal(escapeCsvCell("two\nlines"), '"two\nlines"');
        assert.equal(escapeCsvCell("carriage\rreturn"), '"carriage\rreturn"');
    });

    it("writes empty for null and undefined, and plain words for booleans", () => {
        assert.equal(escapeCsvCell(null), "");
        assert.equal(escapeCsvCell(undefined), "");
        assert.equal(escapeCsvCell(true), "true");
        assert.equal(escapeCsvCell(false), "false");
        assert.equal(escapeCsvCell(42), "42");
        assert.equal(escapeCsvCell(Number.NaN), "");
    });

    it("stops a spreadsheet formula from running: = + - @ tab and carriage return are neutralised", () => {
        for (const attack of ["=HYPERLINK(\"http://evil\")", "+1+1", "-2+3", "@SUM(A1)", "\t=1", "\r=1"]) {
            const cell = escapeCsvCell(attack);
            const visible = cell.startsWith('"') ? cell.slice(1) : cell;
            assert.ok(visible.startsWith("'"), `${JSON.stringify(attack)} -> ${JSON.stringify(cell)}`);
        }
    });

    it("leaves genuine numbers alone, including negatives such as a refund amount", () => {
        assert.equal(escapeCsvCell("-49.99"), "-49.99");
        assert.equal(escapeCsvCell("-5"), "-5");
        assert.equal(escapeCsvCell("49.99"), "49.99");
        assert.equal(escapeCsvCell("-abc"), "'-abc", "a minus sign alone is not a number");
        assert.equal(escapeCsvCell("-1+2"), "'-1+2");
    });

    it("joins a line with commas", () => {
        assert.equal(csvLine(["a", "b,c", null, 3]), 'a,"b,c",,3');
    });
});

describe("subscription rows", () => {
    it("has one cell for every header, in order", () => {
        assert.equal(subscriptionCsvRow(subscription()).length, SUBSCRIPTION_CSV_HEADERS.length);
        assert.equal(subscriptionCsvRow(subscription({ user: null, price: null })).length, SUBSCRIPTION_CSV_HEADERS.length);
    });

    it("says Unavailable for anything the provider never reported, never blank and never 0", () => {
        const row = subscriptionCsvRow(subscription({ price: null, currency: null, purchasedAt: null, expiresAt: null }));
        const at = (header: string) => row[SUBSCRIPTION_CSV_HEADERS.indexOf(header)];
        assert.equal(at("Price"), UNAVAILABLE);
        assert.equal(at("Currency"), UNAVAILABLE);
        assert.equal(at("Purchase date"), UNAVAILABLE);
        assert.equal(at("Renewal / expiration date"), UNAVAILABLE);
    });

    it("marks a subscription with no HealthAge account as Unmatched rather than leaving the user column empty", () => {
        const row = subscriptionCsvRow(subscription({ user: null }));
        assert.equal(row[SUBSCRIPTION_CSV_HEADERS.indexOf("User ID")], "Unmatched");
    });

    it("carries the values through unchanged when they are known", () => {
        const row = subscriptionCsvRow(subscription());
        const at = (header: string) => row[SUBSCRIPTION_CSV_HEADERS.indexOf(header)];
        assert.equal(at("Provider"), "revenuecat");
        assert.equal(at("Status"), "active");
        assert.equal(at("Price"), "49.99");
        assert.equal(at("Currency"), "USD");
        assert.equal(at("Has access"), true);
        assert.equal(at("Auto-renewing"), true);
    });

    it("a hostile name stays inert in the finished line", () => {
        const line = csvLine(subscriptionCsvRow(subscription({ user: { id: "u-2", name: "=cmd|'/c calc'!A1", email: "x@example.com" } })));
        assert.ok(line.includes("'=cmd"), line);
        assert.ok(!/(^|,)=cmd/.test(line));
    });
});

describe("transaction rows", () => {
    it("has one cell for every header, for payments and refunds", () => {
        assert.equal(transactionCsvRow(transaction()).length, TRANSACTION_CSV_HEADERS.length);
        assert.equal(
            transactionCsvRow(transaction({ kind: "refund", refund: { amount: "49.99", refundedAt: "2026-01-05T00:00:00.000Z", reason: "CUSTOMER_SUPPORT", ofTransaction: "tx-1" } as TransactionDto["refund"] })).length,
            TRANSACTION_CSV_HEADERS.length
        );
    });

    it("shows a payment's gross amount and leaves the refund columns empty", () => {
        const row = transactionCsvRow(transaction());
        const at = (header: string) => row[TRANSACTION_CSV_HEADERS.indexOf(header)];
        assert.equal(at("Amount (gross)"), "49.99");
        assert.equal(at("Currency"), "USD");
        assert.equal(at("Refund amount"), "");
    });

    it("shows a refund in the refund columns and does not repeat it as gross money", () => {
        const row = transactionCsvRow(
            transaction({ kind: "refund", amount: null, refund: { amount: "49.99", refundedAt: "2026-01-05T00:00:00.000Z", reason: "CUSTOMER_SUPPORT", ofTransaction: "tx-1" } as TransactionDto["refund"] })
        );
        const at = (header: string) => row[TRANSACTION_CSV_HEADERS.indexOf(header)];
        assert.equal(at("Amount (gross)"), "");
        assert.equal(at("Refund amount"), "49.99");
        assert.equal(at("Refund reason"), "CUSTOMER_SUPPORT");
        assert.equal(at("Refunds transaction"), "tx-1");
        assert.equal(at("Currency"), "USD");
    });

    it("says Unavailable for an amount nobody reported, and keeps provider-reported proceeds separate", () => {
        const unknown = transactionCsvRow(transaction({ amount: null, currency: null, amountUsd: null, proceedsUsd: null }));
        const at = (row: unknown[], header: string) => row[TRANSACTION_CSV_HEADERS.indexOf(header)];
        assert.equal(at(unknown, "Amount (gross)"), UNAVAILABLE);
        assert.equal(at(unknown, "Currency"), UNAVAILABLE);
        assert.equal(at(unknown, "Amount (USD, provider-reported)"), UNAVAILABLE);
        assert.equal(at(unknown, "Provider-reported proceeds (USD)"), UNAVAILABLE);

        const known = transactionCsvRow(transaction({ proceedsUsd: "34.99" }));
        assert.equal(at(known, "Provider-reported proceeds (USD)"), "34.99");
        assert.equal(at(known, "Amount (gross)"), "49.99", "gross and proceeds are different columns");
    });
});

describe("export limits and file names", () => {
    it("names the file for what it contains and the day it was taken", () => {
        assert.equal(csvFilename("subscriptions", new Date("2026-03-04T10:00:00Z")), "healthage-subscriptions-2026-03-04.csv");
        assert.equal(csvFilename("transactions", new Date("2026-03-04T10:00:00Z")), "healthage-transactions-2026-03-04.csv");
    });

    it("has a fixed ceiling so one request cannot read the whole ledger into memory", () => {
        assert.equal(MAX_EXPORT_ROWS, 50_000);
    });
});
