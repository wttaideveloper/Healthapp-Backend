import type Stripe from "stripe";

import { redact } from "./stripe.readiness";
import { inspectStripeCustomer, subscriptionsBlockingReplacement } from "./stripe.customers";
import { stripeStanding, subscriptionLivemode, type StripeSettings } from "./stripe.mode";

/**
 * What switching (or having switched) Stripe configuration means for the accounts that have Stripe records: which customers
 * the configured key can see, which bindings would be replaced at the next checkout, and which subscriptions grant access
 * under the given settings. Used by scripts/stripe-migration-report.ts.
 *
 * READ ONLY: SELECT statements and Stripe retrieve/list calls. It changes nothing anywhere.
 */

export type Query = <T>(sql: string) => Promise<T[]>;

type CustomerRow = { user_id: string; stripe_customer_id: string };
type SubscriptionRow = {
    user_id: string;
    stripe_customer_id: string;
    stripe_subscription_id: string;
    status: string;
    provider_status: string;
    current_period_end: Date | string | null;
    payload_json: unknown;
};

export type CustomerReport = {
    userId: string;
    customerId: string;
    inStripe: string;
    nextCheckout: "keeps the customer" | "creates a new customer" | "refused: has a live subscription (check the key)" | "unknown (Stripe error)";
};

export type SubscriptionReport = {
    userId: string;
    subscriptionId: string;
    status: string;
    periodEnd: string | null;
    livemode: boolean | null;
    /** What the access check gives under these settings. */
    access: "grants Pro" | "grants Pro (listed test grant)" | "grants nothing (Test mode on a live server)" | "grants nothing (ended or unpaid)";
};

/** One id of STRIPE_TEST_ACCESS_SUBSCRIPTION_IDS: whether the access it is meant to preserve really is preserved. */
export type TestGrantReport = { subscriptionId: string; keepsAccess: boolean; periodEnd: string | null; detail: string };

export type MigrationReport = { mode: string; customers: CustomerReport[]; subscriptions: SubscriptionReport[]; testGrants: TestGrantReport[] };

export async function buildStripeMigrationReport(input: {
    query: Query;
    stripe: Stripe;
    settings: StripeSettings;
    now?: Date;
}): Promise<MigrationReport> {
    const now = input.now ?? new Date();
    const customers = await input.query<CustomerRow>(`SELECT user_id, stripe_customer_id FROM stripe_customers ORDER BY created_at, stripe_customer_id`);
    const subscriptions = await input.query<SubscriptionRow>(
        `SELECT user_id, stripe_customer_id, stripe_subscription_id, status, provider_status, current_period_end, payload_json
         FROM stripe_subscriptions ORDER BY created_at, stripe_subscription_id`
    );
    const endOf = (row: SubscriptionRow): Date | null => (row.current_period_end ? new Date(row.current_period_end) : null);

    const subscriptionReports: SubscriptionReport[] = subscriptions.map((row) => {
        const end = endOf(row);
        const paidUp =
            ["active", "trialing"].includes(row.status) && !["refunded", "disputed"].includes(row.provider_status) && (!end || end.getTime() > now.getTime());
        const standing = stripeStanding(input.settings, { stripeSubscriptionId: row.stripe_subscription_id, currentPeriodEnd: end, payloadJson: row.payload_json });
        return {
            userId: row.user_id,
            subscriptionId: row.stripe_subscription_id,
            status: row.status,
            periodEnd: end ? end.toISOString() : null,
            livemode: subscriptionLivemode(row.payload_json),
            access: !paidUp
                ? "grants nothing (ended or unpaid)"
                : standing === "normal"
                  ? "grants Pro"
                  : standing === "test_grant"
                    ? "grants Pro (listed test grant)"
                    : "grants nothing (Test mode on a live server)",
        };
    });

    const customerReports: CustomerReport[] = [];
    for (const customer of customers) {
        const base = { userId: customer.user_id, customerId: customer.stripe_customer_id };
        try {
            const check = await inspectStripeCustomer(input.stripe, customer.stripe_customer_id);
            if (check === "usable") {
                customerReports.push({ ...base, inStripe: "found", nextCheckout: "keeps the customer" });
                continue;
            }
            const recorded = subscriptions
                .filter((row) => row.user_id === customer.user_id && row.stripe_customer_id === customer.stripe_customer_id)
                .map((row) => ({ status: row.status, payloadJson: row.payload_json }));
            customerReports.push({
                ...base,
                inStripe: check === "deleted" ? "deleted in Stripe" : "not found with this key",
                nextCheckout: subscriptionsBlockingReplacement(recorded).length > 0 ? "refused: has a live subscription (check the key)" : "creates a new customer",
            });
        } catch (error) {
            customerReports.push({ ...base, inStripe: redact(error instanceof Error ? error.message : String(error)), nextCheckout: "unknown (Stripe error)" });
        }
    }

    // A mistyped id would silently take the access away, so every listed id is accounted for.
    const testGrants: TestGrantReport[] = (input.settings.mode === "live" ? [...input.settings.testAccessSubscriptionIds] : []).map((subscriptionId) => {
        const found = subscriptionReports.find((row) => row.subscriptionId === subscriptionId);
        if (!found) return { subscriptionId, keepsAccess: false, periodEnd: null, detail: "NOT FOUND in this database (check the id)" };
        const keepsAccess = found.access === "grants Pro (listed test grant)" || found.access === "grants Pro";
        return { subscriptionId, keepsAccess, periodEnd: found.periodEnd, detail: found.access };
    });

    return { mode: input.settings.mode, customers: customerReports, subscriptions: subscriptionReports, testGrants };
}
