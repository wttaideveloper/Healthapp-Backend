import z from "zod";

import {
    deriveState,
    mapRevenueCatStore,
    parseDate,
    type PurchaseObservation,
} from "./revenuecat.model";

/**
 * Server-side verification of a customer against the RevenueCat REST API (v1 "Get or Create Subscriber",
 * GET /v1/subscribers/{app_user_id}). v1 is the endpoint RevenueCat serves for App Store / Play Store
 * subscriptions; the v2 subscription endpoints are for RevenueCat Billing and the Web SDK.
 *
 * The call is authenticated with a SECRET API key (REVENUECAT_SECRET_API_KEY) that only the backend holds.
 *
 * Two outcomes are kept strictly apart, because they have opposite consequences:
 *   - RevenueCat ANSWERED: the answer is verified fact (including "nothing active").
 *   - RevenueCat could NOT be asked (not configured, timeout, 5xx, 429, 401/403, malformed): nothing is known.
 *     That throws RevenueCatUnavailableError and must never be read as "no entitlement": it grants nothing and
 *     revokes nothing.
 */

export type RevenueCatUnavailableReason =
    | "not_configured"
    | "timeout"
    | "network"
    | "rate_limited"
    | "server_error"
    | "unauthorized"
    | "bad_response";

export class RevenueCatUnavailableError extends Error {
    constructor(
        readonly reason: RevenueCatUnavailableReason,
        /** Worth retrying later (false for a configuration problem an operator must fix). */
        readonly retryable: boolean
    ) {
        super(`RevenueCat verification unavailable: ${reason}`);
        this.name = "RevenueCatUnavailableError";
    }
}

const subscriptionSchema = z
    .object({
        store: z.string().nullish(),
        store_transaction_id: z.union([z.string(), z.number()]).nullish(),
        expires_date: z.string().nullish(),
        purchase_date: z.string().nullish(),
        original_purchase_date: z.string().nullish(),
        period_type: z.string().nullish(),
        is_sandbox: z.boolean().nullish(),
        unsubscribe_detected_at: z.string().nullish(),
        billing_issues_detected_at: z.string().nullish(),
        grace_period_expires_date: z.string().nullish(),
        refunded_at: z.string().nullish(),
        auto_resume_date: z.string().nullish(),
        ownership_type: z.string().nullish(),
    })
    .loose();

const entitlementSchema = z
    .object({
        expires_date: z.string().nullish(),
        grace_period_expires_date: z.string().nullish(),
        product_identifier: z.string().nullish(),
        purchase_date: z.string().nullish(),
    })
    .loose();

export const subscriberResponseSchema = z
    .object({
        request_date: z.string().nullish(),
        request_date_ms: z.number().nullish(),
        subscriber: z
            .object({
                original_app_user_id: z.string().nullish(),
                entitlements: z.record(z.string(), entitlementSchema).nullish(),
                subscriptions: z.record(z.string(), subscriptionSchema).nullish(),
            })
            .loose(),
    })
    .loose();

export type SubscriberResponse = z.infer<typeof subscriberResponseSchema>;

export type VerifiedSubscriber = {
    /** When RevenueCat answered, on RevenueCat's clock. Orders this read against webhook events. */
    verifiedAt: Date;
    originalAppUserId: string | null;
    /** The Pro purchase(s) RevenueCat reports for this customer: active ones and, for bookkeeping, ended ones. */
    observations: PurchaseObservation[];
    /** RevenueCat reports a Pro purchase on a store this app does not sell through (ignored, never granted). */
    ignoredUnsupportedStore: boolean;
};

export type RevenueCatVerifier = {
    /** Whether verification can run at all (a secret API key is configured). */
    isConfigured(): boolean;
    /** Reads and normalizes the customer `appUserId`. Throws RevenueCatUnavailableError when it cannot be asked. */
    verifyCustomer(appUserId: string): Promise<VerifiedSubscriber>;
};

export type RevenueCatClientOptions = {
    secretApiKey?: string;
    baseUrl?: string;
    entitlementId: string;
    acceptSandbox: boolean;
    timeoutMs: number;
    fetchImpl?: typeof fetch;
    now?: () => Date;
};

/** Turns a RevenueCat subscriber read into observations. Pure: exported for tests. */
export function normalizeSubscriber(
    response: SubscriberResponse,
    options: { appUserId: string; entitlementId: string; acceptSandbox: boolean; receivedAt: Date }
): VerifiedSubscriber {
    const { subscriber } = response;
    const verifiedAt = parseDate(response.request_date_ms) ?? parseDate(response.request_date) ?? options.receivedAt;
    const now = verifiedAt;

    const entitlement = subscriber.entitlements?.[options.entitlementId] ?? null;
    const base: VerifiedSubscriber = {
        verifiedAt,
        originalAppUserId: subscriber.original_app_user_id ?? null,
        observations: [],
        ignoredUnsupportedStore: false,
    };
    if (!entitlement) return base;

    const productId = entitlement.product_identifier ?? null;
    const subscription = productId ? (subscriber.subscriptions?.[productId] ?? null) : null;
    if (!subscription) return base;

    const mapped = mapRevenueCatStore(subscription.store);
    if (!mapped) return { ...base, ignoredUnsupportedStore: true };
    if (subscription.is_sandbox && !options.acceptSandbox) return base;

    const expiresAt = parseDate(subscription.expires_date) ?? parseDate(entitlement.expires_date);
    // A subscription without an end date is not something this app sells; do not guess that it never ends.
    if (!expiresAt) return base;

    const graceFromStore =
        parseDate(subscription.grace_period_expires_date) ?? parseDate(entitlement.grace_period_expires_date);
    const refundedAt = parseDate(subscription.refunded_at);
    const unsubscribeAt = parseDate(subscription.unsubscribe_detected_at);
    const billingIssueAt = parseDate(subscription.billing_issues_detected_at);

    const state = deriveState(
        {
            expiresAt,
            // RevenueCat keeps a past grace date on the record; deriveState only honours one that is still open.
            gracePeriodExpiresAt: graceFromStore,
            periodType: subscription.period_type ?? null,
            cancelled: unsubscribeAt !== null,
            billingIssue: billingIssueAt !== null,
            paused: false,
            refundedAt,
            revokedAt: null,
            expired: false,
        },
        now
    );

    const transactionId =
        subscription.store_transaction_id !== null && subscription.store_transaction_id !== undefined
            ? String(subscription.store_transaction_id).trim()
            : "";
    const purchaseDate = parseDate(subscription.original_purchase_date) ?? parseDate(subscription.purchase_date);
    // v1 does not return the original transaction id; fall back to a stable synthetic key rather than dropping it.
    const identifier =
        transactionId || `rc:${productId}:${purchaseDate ? purchaseDate.getTime() : expiresAt.getTime()}`;

    base.observations.push({
        store: mapped.store,
        platform: mapped.platform,
        originalTransactionId: null,
        transactionIds: [identifier],
        latestTransactionId: identifier,
        productId,
        entitlementId: options.entitlementId,
        expiresAt,
        gracePeriodExpiresAt: graceFromStore,
        status: state.status,
        isActive: state.isActive,
        autoRenewing: state.autoRenewing,
        revokedAt: state.revokedAt,
        isSandbox: Boolean(subscription.is_sandbox),
        observedAt: verifiedAt,
        rcAppUserId: options.appUserId,
        source: "revenuecat_api",
        requireExistingRow: false,
        purchasedAt: parseDate(subscription.original_purchase_date) ?? parseDate(subscription.purchase_date),
        latestPurchaseAt: parseDate(subscription.purchase_date),
        cancelledAt: unsubscribeAt,
    });
    return base;
}

export function createRevenueCatClient(options: RevenueCatClientOptions): RevenueCatVerifier {
    const fetchImpl = options.fetchImpl ?? fetch;
    const baseUrl = (options.baseUrl ?? "https://api.revenuecat.com").replace(/\/+$/, "");
    const now = options.now ?? (() => new Date());

    return {
        isConfigured: () => Boolean(options.secretApiKey),

        async verifyCustomer(appUserId: string): Promise<VerifiedSubscriber> {
            if (!options.secretApiKey) {
                throw new RevenueCatUnavailableError("not_configured", false);
            }

            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), options.timeoutMs);
            let response: Response;
            try {
                response = await fetchImpl(`${baseUrl}/v1/subscribers/${encodeURIComponent(appUserId)}`, {
                    method: "GET",
                    headers: {
                        Authorization: `Bearer ${options.secretApiKey}`,
                        Accept: "application/json",
                    },
                    signal: controller.signal,
                });
            } catch (error) {
                const aborted = (error as { name?: string } | null)?.name === "AbortError";
                throw new RevenueCatUnavailableError(aborted ? "timeout" : "network", true);
            } finally {
                clearTimeout(timer);
            }

            if (response.status === 401 || response.status === 403) {
                // The key is wrong or revoked: an operator problem, not a customer problem. Never log the key.
                throw new RevenueCatUnavailableError("unauthorized", false);
            }
            if (response.status === 429) throw new RevenueCatUnavailableError("rate_limited", true);
            if (response.status >= 500) throw new RevenueCatUnavailableError("server_error", true);
            if (response.status !== 200 && response.status !== 201) {
                throw new RevenueCatUnavailableError("bad_response", true);
            }

            let body: unknown;
            try {
                body = await response.json();
            } catch {
                throw new RevenueCatUnavailableError("bad_response", true);
            }
            const parsed = subscriberResponseSchema.safeParse(body);
            if (!parsed.success) {
                throw new RevenueCatUnavailableError("bad_response", true);
            }

            return normalizeSubscriber(parsed.data, {
                appUserId,
                entitlementId: options.entitlementId,
                acceptSandbox: options.acceptSandbox,
                receivedAt: now(),
            });
        },
    };
}
