import { sql, type SQL } from "drizzle-orm";
import z from "zod";

import type { DB } from "@db/index";
import { trimDecimal } from "./billing.money";
import { defaultStripeSettings, type StripeSettings } from "@modules/stripe/stripe.mode";

/**
 * Read side of the admin "Subscriptions & Purchases" module.
 *
 * Every filter is validated by zod, bound as a query parameter and applied in SQL, and every sort key comes from a
 * whitelist, so nothing from the request is ever concatenated into a statement. Pagination is real: a page is a LIMIT /
 * OFFSET of the filtered set, and the total is a separate COUNT of the same filter.
 */

/* ------------------------------------------------------------------------------------------------------------- */
/* Vocabulary                                                                                                     */
/* ------------------------------------------------------------------------------------------------------------- */

export const PROVIDERS = ["revenuecat", "stripe"] as const;
export const PLATFORMS = ["ios", "android", "macos", "web_desktop"] as const;
export const SUBSCRIPTION_STATUSES = [
    "active",
    "trialing",
    "cancelled",
    "grace_period",
    "billing_issue",
    "paused",
    "expired",
    "refunded",
    "revoked",
    "pending",
] as const;
export const TRANSACTION_KINDS = ["initial_purchase", "renewal", "trial_start", "purchase", "refund"] as const;
export const TRANSACTION_STATUSES = ["completed", "refunded", "reversed"] as const;
export const SANDBOX_MODES = ["include", "exclude", "only"] as const;

export const MAX_PAGE_SIZE = 100;
export const DEFAULT_PAGE_SIZE = 25;

const isoDate = z
    .string()
    .trim()
    .refine(
        (value) => /^\d{4}-\d{2}-\d{2}(T[0-9:.]+(Z|[+-]\d{2}:\d{2})?)?$/.test(value) && !Number.isNaN(Date.parse(value)),
        "Expected an ISO date (YYYY-MM-DD) or date-time"
    );

const searchText = z.string().trim().min(1).max(120);

const pagination = {
    page: z.coerce.number().int().min(1).max(100_000).default(1),
    pageSize: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
};

/** `from` may not be after `to`: an inverted range would silently return nothing. */
function orderedRange<T extends Record<string, unknown>>(data: T, from: keyof T, to: keyof T): boolean {
    const start = data[from];
    const end = data[to];
    return typeof start !== "string" || typeof end !== "string" || Date.parse(start) <= Date.parse(end);
}

export const subscriptionFiltersSchema = z
    .object({
        q: searchText.optional(),
        provider: z.enum(PROVIDERS).optional(),
        platform: z.enum(PLATFORMS).optional(),
        status: z.enum(SUBSCRIPTION_STATUSES).optional(),
        product: z.string().trim().min(1).max(200).optional(),
        purchasedFrom: isoDate.optional(),
        purchasedTo: isoDate.optional(),
        expiresFrom: isoDate.optional(),
        expiresTo: isoDate.optional(),
        sandbox: z.enum(SANDBOX_MODES).default("include"),
    })
    .refine((data) => orderedRange(data, "purchasedFrom", "purchasedTo"), { message: "purchasedFrom is after purchasedTo", path: ["purchasedFrom"] })
    .refine((data) => orderedRange(data, "expiresFrom", "expiresTo"), { message: "expiresFrom is after expiresTo", path: ["expiresFrom"] });

export const SUBSCRIPTION_SORTS = ["purchased_desc", "purchased_asc", "expires_desc", "expires_asc", "user_asc", "status_asc"] as const;

export const subscriptionListQuerySchema = z
    .object({
        q: searchText.optional(),
        provider: z.enum(PROVIDERS).optional(),
        platform: z.enum(PLATFORMS).optional(),
        status: z.enum(SUBSCRIPTION_STATUSES).optional(),
        product: z.string().trim().min(1).max(200).optional(),
        purchasedFrom: isoDate.optional(),
        purchasedTo: isoDate.optional(),
        expiresFrom: isoDate.optional(),
        expiresTo: isoDate.optional(),
        sandbox: z.enum(SANDBOX_MODES).default("include"),
        sort: z.enum(SUBSCRIPTION_SORTS).default("purchased_desc"),
        ...pagination,
    })
    .refine((data) => orderedRange(data, "purchasedFrom", "purchasedTo"), { message: "purchasedFrom is after purchasedTo", path: ["purchasedFrom"] })
    .refine((data) => orderedRange(data, "expiresFrom", "expiresTo"), { message: "expiresFrom is after expiresTo", path: ["expiresFrom"] });

export const TRANSACTION_SORTS = ["occurred_desc", "occurred_asc", "amount_desc", "user_asc"] as const;

const transactionFilterShape = {
    q: searchText.optional(),
    provider: z.enum(PROVIDERS).optional(),
    platform: z.enum(PLATFORMS).optional(),
    product: z.string().trim().min(1).max(200).optional(),
    kind: z.enum(TRANSACTION_KINDS).optional(),
    status: z.enum(TRANSACTION_STATUSES).optional(),
    from: isoDate.optional(),
    to: isoDate.optional(),
    sandbox: z.enum(SANDBOX_MODES).default("include"),
};

export const transactionFiltersSchema = z
    .object(transactionFilterShape)
    .refine((data) => orderedRange(data, "from", "to"), { message: "from is after to", path: ["from"] });

export const transactionListQuerySchema = z
    .object({ ...transactionFilterShape, sort: z.enum(TRANSACTION_SORTS).default("occurred_desc"), ...pagination })
    .refine((data) => orderedRange(data, "from", "to"), { message: "from is after to", path: ["from"] });

export const summaryQuerySchema = z
    .object({
        provider: z.enum(PROVIDERS).optional(),
        platform: z.enum(PLATFORMS).optional(),
        from: isoDate.optional(),
        to: isoDate.optional(),
        // Test purchases are not revenue: the default leaves them out of every figure.
        sandbox: z.enum(SANDBOX_MODES).default("exclude"),
    })
    .refine((data) => orderedRange(data, "from", "to"), { message: "from is after to", path: ["from"] });

export type SubscriptionFilters = z.infer<typeof subscriptionFiltersSchema>;
export type SubscriptionListQuery = z.infer<typeof subscriptionListQuerySchema>;
export type TransactionFilters = z.infer<typeof transactionFiltersSchema>;
export type TransactionListQuery = z.infer<typeof transactionListQuerySchema>;
export type SummaryQuery = z.infer<typeof summaryQuerySchema>;

/* ------------------------------------------------------------------------------------------------------------- */
/* Filter -> SQL                                                                                                  */
/* ------------------------------------------------------------------------------------------------------------- */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** % and _ typed by the admin are searched for literally, not as wildcards. */
export const likePattern = (text: string): string => `%${text.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;

/** A date-only upper bound means "through the end of that day". */
const lowerBound = (value: string): string => (value.length === 10 ? `${value}T00:00:00.000Z` : new Date(value).toISOString());
const upperBound = (value: string): { value: string; inclusive: boolean } =>
    value.length === 10
        ? { value: new Date(Date.parse(`${value}T00:00:00.000Z`) + 24 * 60 * 60 * 1000).toISOString(), inclusive: false }
        : { value: new Date(value).toISOString(), inclusive: true };

function dateRange(column: string, from: string | undefined, to: string | undefined): SQL[] {
    const col = sql.raw(column);
    const out: SQL[] = [];
    if (from) out.push(sql`${col} >= ${lowerBound(from)}::timestamptz`);
    if (to) {
        const bound = upperBound(to);
        out.push(bound.inclusive ? sql`${col} <= ${bound.value}::timestamptz` : sql`${col} < ${bound.value}::timestamptz`);
    }
    return out;
}

function sandboxCondition(mode: (typeof SANDBOX_MODES)[number], column: string): SQL[] {
    const col = sql.raw(column);
    return mode === "exclude" ? [sql`${col} = false`] : mode === "only" ? [sql`${col} = true`] : [];
}

function whereOf(conditions: SQL[]): SQL {
    return conditions.length > 0 ? sql`WHERE ${sql.join(conditions, sql` AND `)}` : sql``;
}

export function subscriptionConditions(filters: SubscriptionFilters): SQL[] {
    const conditions: SQL[] = [];
    if (filters.provider) conditions.push(sql`o.provider = ${filters.provider}`);
    if (filters.platform) conditions.push(sql`o.platform = ${filters.platform}`);
    if (filters.status) conditions.push(sql`o.status = ${filters.status}`);
    if (filters.product) conditions.push(sql`o.product_id = ${filters.product}`);
    if (filters.q) {
        const pattern = likePattern(filters.q);
        const textMatch = sql`(o.user_name ILIKE ${pattern} ESCAPE '\\' OR o.user_email ILIKE ${pattern} ESCAPE '\\'
            OR o.provider_customer_id ILIKE ${pattern} ESCAPE '\\' OR o.provider_subscription_id ILIKE ${pattern} ESCAPE '\\')`;
        conditions.push(UUID.test(filters.q) ? sql`(o.user_id = ${filters.q}::uuid OR ${textMatch})` : textMatch);
    }
    conditions.push(...dateRange("o.purchased_at", filters.purchasedFrom, filters.purchasedTo));
    conditions.push(...dateRange("o.expires_at", filters.expiresFrom, filters.expiresTo));
    conditions.push(...sandboxCondition(filters.sandbox, "o.is_sandbox"));
    return conditions;
}

export function transactionConditions(filters: TransactionFilters): SQL[] {
    const conditions: SQL[] = [];
    if (filters.provider) conditions.push(sql`t.provider = ${filters.provider}`);
    if (filters.platform) conditions.push(sql`t.platform = ${filters.platform}`);
    if (filters.product) conditions.push(sql`t.product_id = ${filters.product}`);
    if (filters.kind) conditions.push(sql`t.kind = ${filters.kind}`);
    if (filters.status) conditions.push(sql`t.status = ${filters.status}`);
    if (filters.q) {
        const pattern = likePattern(filters.q);
        const textMatch = sql`(u.name ILIKE ${pattern} ESCAPE '\\' OR u.email ILIKE ${pattern} ESCAPE '\\'
            OR t.provider_transaction_id ILIKE ${pattern} ESCAPE '\\' OR t.provider_customer_id ILIKE ${pattern} ESCAPE '\\')`;
        conditions.push(UUID.test(filters.q) ? sql`(t.user_id = ${filters.q}::uuid OR ${textMatch})` : textMatch);
    }
    conditions.push(...dateRange("t.occurred_at", filters.from, filters.to));
    conditions.push(...sandboxCondition(filters.sandbox, "t.is_sandbox"));
    return conditions;
}

const SUBSCRIPTION_ORDER: Record<(typeof SUBSCRIPTION_SORTS)[number], SQL> = {
    purchased_desc: sql`o.purchased_at DESC NULLS LAST, o.record_id`,
    purchased_asc: sql`o.purchased_at ASC NULLS LAST, o.record_id`,
    expires_desc: sql`o.expires_at DESC NULLS LAST, o.record_id`,
    expires_asc: sql`o.expires_at ASC NULLS LAST, o.record_id`,
    user_asc: sql`lower(o.user_name) ASC NULLS LAST, o.record_id`,
    status_asc: sql`o.status ASC, o.purchased_at DESC NULLS LAST, o.record_id`,
};

const TRANSACTION_ORDER: Record<(typeof TRANSACTION_SORTS)[number], SQL> = {
    occurred_desc: sql`t.occurred_at DESC, t.id`,
    occurred_asc: sql`t.occurred_at ASC, t.id`,
    amount_desc: sql`coalesce(t.amount, t.refund_amount) DESC NULLS LAST, t.occurred_at DESC, t.id`,
    user_asc: sql`lower(u.name) ASC NULLS LAST, t.occurred_at DESC, t.id`,
};

/* ------------------------------------------------------------------------------------------------------------- */
/* Rows -> DTOs                                                                                                   */
/* ------------------------------------------------------------------------------------------------------------- */

type Row = Record<string, any>;

const rowsOf = (result: unknown): Row[] => ((result as { rows?: Row[] }).rows ?? []) as Row[];

export const toIso = (value: unknown): string | null => {
    if (value === null || value === undefined) return null;
    const date = value instanceof Date ? value : new Date(String(value));
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

/** A numeric column as a plain decimal string ("49", "49.5"); null stays null so the console can say "Unavailable". */
const money = (value: unknown): string | null => (value === null || value === undefined ? null : trimDecimal(String(value)));

export type SubscriptionDto = ReturnType<typeof subscriptionDto>;

export function subscriptionDto(row: Row) {
    return {
        provider: row.provider as (typeof PROVIDERS)[number],
        id: row.record_id as string,
        user: row.user_id ? { id: row.user_id as string, name: (row.user_name as string | null) ?? null, email: (row.user_email as string | null) ?? null } : null,
        productId: (row.product_id as string | null) ?? null,
        entitlementId: (row.entitlement_id as string | null) ?? null,
        platform: row.platform as string,
        status: row.status as string,
        providerStatus: (row.provider_status as string | null) ?? null,
        hasAccess: Boolean(row.effective_access ?? row.has_access),
        purchasedAt: toIso(row.purchased_at),
        expiresAt: toIso(row.expires_at),
        cancelledAt: toIso(row.cancelled_at),
        autoRenewing: typeof row.auto_renewing === "boolean" ? row.auto_renewing : null,
        isSandbox: Boolean(row.is_sandbox),
        providerCustomerId: (row.provider_customer_id as string | null) ?? null,
        providerSubscriptionId: (row.provider_subscription_id as string | null) ?? null,
        lastSyncedAt: toIso(row.last_synced_at),
        lastSyncSource: (row.last_sync_source as string | null) ?? null,
        price: money(row.price),
        currency: (row.currency as string | null) ?? null,
        recordedAt: toIso(row.recorded_at),
    };
}

export type TransactionDto = ReturnType<typeof transactionDto>;

export function transactionDto(row: Row) {
    return {
        id: row.id as string,
        provider: row.provider as (typeof PROVIDERS)[number],
        transactionId: row.provider_transaction_id as string,
        kind: row.kind as string,
        status: row.status as string,
        user: row.user_id ? { id: row.user_id as string, name: (row.user_name as string | null) ?? null, email: (row.user_email as string | null) ?? null } : null,
        providerCustomerId: (row.provider_customer_id as string | null) ?? null,
        providerSubscriptionId: (row.provider_subscription_id as string | null) ?? null,
        productId: (row.product_id as string | null) ?? null,
        platform: (row.platform as string | null) ?? null,
        isSandbox: Boolean(row.is_sandbox),
        // Gross charged, as the provider reported it. null = the provider did not give an amount.
        amount: money(row.amount),
        currency: (row.currency as string | null) ?? null,
        amountUsd: money(row.amount_usd),
        proceedsUsd: money(row.proceeds_usd),
        taxPercentage: money(row.tax_percentage),
        commissionPercentage: money(row.commission_percentage),
        refund:
            row.kind === "refund" || row.refund_amount !== null
                ? {
                      amount: money(row.refund_amount),
                      refundedAt: toIso(row.refunded_at),
                      reason: (row.refund_reason as string | null) ?? null,
                      ofTransaction: typeof row.refund_of_key === "string" ? row.refund_of_key.replace(/^payment:/, "") : null,
                  }
                : null,
        occurredAt: toIso(row.occurred_at),
        expiresAt: toIso(row.expires_at),
        source: row.source as string,
    };
}

/* ------------------------------------------------------------------------------------------------------------- */
/* Queries                                                                                                        */
/* ------------------------------------------------------------------------------------------------------------- */

/**
 * The subscriptions view, as `o`, with `effective_access`: what the access check actually grants on this server. On a live
 * server a Stripe Test-mode subscription grants nothing unless it is a listed test grant (see stripe.mode.ts and
 * entitlement.service.ts), so the console must not say it has access.
 */
function subscriptionSource(stripe: StripeSettings): SQL {
    let access: SQL = sql`v.has_access`;
    if (stripe.mode === "live") {
        const granted = [...stripe.testAccessSubscriptionIds];
        const grant: SQL = granted.length
            ? sql`(v.provider_subscription_id IN (${sql.join(granted.map((id) => sql`${id}`), sql`, `)}) AND v.expires_at IS NOT NULL)`
            : sql`false`;
        access = sql`(v.has_access AND (v.provider <> 'stripe' OR NOT v.is_sandbox OR ${grant}))`;
    }
    return sql`(SELECT v.*, ${access} AS effective_access FROM admin_subscription_overview v) o`;
}

export async function listSubscriptions(db: DB, query: SubscriptionListQuery, stripe: StripeSettings = defaultStripeSettings()) {
    const where = whereOf(subscriptionConditions(query));
    const offset = (query.page - 1) * query.pageSize;

    const [countResult, pageResult] = await Promise.all([
        db.execute(sql`SELECT count(*)::int AS total FROM admin_subscription_overview o ${where}`),
        db.execute(sql`
            SELECT o.* FROM ${subscriptionSource(stripe)} ${where}
            ORDER BY ${SUBSCRIPTION_ORDER[query.sort]}
            LIMIT ${query.pageSize} OFFSET ${offset}`),
    ]);

    return {
        total: Number(rowsOf(countResult)[0]?.total ?? 0),
        page: query.page,
        pageSize: query.pageSize,
        items: rowsOf(pageResult).map(subscriptionDto),
    };
}

/** Every row of a filter, in pages, for the CSV export. Stops once `limit` is reached. */
export async function* iterateSubscriptions(
    db: DB,
    filters: SubscriptionFilters,
    sort: (typeof SUBSCRIPTION_SORTS)[number] = "purchased_desc",
    stripe: StripeSettings = defaultStripeSettings()
) {
    const where = whereOf(subscriptionConditions(filters));
    const size = 1000;
    for (let offset = 0; ; offset += size) {
        const rows = rowsOf(
            await db.execute(sql`SELECT o.* FROM ${subscriptionSource(stripe)} ${where} ORDER BY ${SUBSCRIPTION_ORDER[sort]} LIMIT ${size} OFFSET ${offset}`)
        );
        if (rows.length === 0) return;
        yield rows.map(subscriptionDto);
        if (rows.length < size) return;
    }
}

export async function countSubscriptions(db: DB, filters: SubscriptionFilters): Promise<number> {
    const where = whereOf(subscriptionConditions(filters));
    return Number(rowsOf(await db.execute(sql`SELECT count(*)::int AS total FROM admin_subscription_overview o ${where}`))[0]?.total ?? 0);
}

const TRANSACTION_SELECT = sql`
    SELECT t.*, u.name AS user_name, u.email AS user_email
    FROM billing_transactions t LEFT JOIN users u ON u.id = t.user_id`;

export async function listTransactions(db: DB, query: TransactionListQuery) {
    const where = whereOf(transactionConditions(query));
    const offset = (query.page - 1) * query.pageSize;

    const [countResult, pageResult] = await Promise.all([
        db.execute(sql`SELECT count(*)::int AS total FROM billing_transactions t LEFT JOIN users u ON u.id = t.user_id ${where}`),
        db.execute(sql`${TRANSACTION_SELECT} ${where} ORDER BY ${TRANSACTION_ORDER[query.sort]} LIMIT ${query.pageSize} OFFSET ${offset}`),
    ]);

    return {
        total: Number(rowsOf(countResult)[0]?.total ?? 0),
        page: query.page,
        pageSize: query.pageSize,
        items: rowsOf(pageResult).map(transactionDto),
    };
}

export async function* iterateTransactions(db: DB, filters: TransactionFilters, sort: (typeof TRANSACTION_SORTS)[number] = "occurred_desc") {
    const where = whereOf(transactionConditions(filters));
    const size = 1000;
    for (let offset = 0; ; offset += size) {
        const rows = rowsOf(await db.execute(sql`${TRANSACTION_SELECT} ${where} ORDER BY ${TRANSACTION_ORDER[sort]} LIMIT ${size} OFFSET ${offset}`));
        if (rows.length === 0) return;
        yield rows.map(transactionDto);
        if (rows.length < size) return;
    }
}

export async function countTransactions(db: DB, filters: TransactionFilters): Promise<number> {
    const where = whereOf(transactionConditions(filters));
    return Number(
        rowsOf(await db.execute(sql`SELECT count(*)::int AS total FROM billing_transactions t LEFT JOIN users u ON u.id = t.user_id ${where}`))[0]?.total ?? 0
    );
}

/** Option lists for the filter dropdowns: the products that actually appear in the data. */
export async function listFilterOptions(db: DB) {
    const rows = rowsOf(
        await db.execute(sql`
            SELECT DISTINCT product_id FROM (
                SELECT product_id FROM admin_subscription_overview
                UNION SELECT product_id FROM billing_transactions
            ) p WHERE product_id IS NOT NULL ORDER BY product_id`)
    );
    return { products: rows.map((row) => row.product_id as string) };
}

export async function getSubscriptionDetail(db: DB, provider: (typeof PROVIDERS)[number], id: string, stripe: StripeSettings = defaultStripeSettings()) {
    const rows = rowsOf(await db.execute(sql`SELECT o.* FROM ${subscriptionSource(stripe)} WHERE o.provider = ${provider} AND o.record_id = ${id}::uuid`));
    const row = rows[0];
    if (!row) return null;
    const subscription = subscriptionDto(row);

    let userStatus: string | null = null;
    if (subscription.user) {
        const userRows = rowsOf(await db.execute(sql`SELECT status, created_at FROM users WHERE id = ${subscription.user.id}::uuid`));
        userStatus = (userRows[0]?.status as string | undefined) ?? null;
    }

    const subscriptionKey = subscription.providerSubscriptionId;
    const transactions = subscriptionKey
        ? rowsOf(
              await db.execute(sql`${TRANSACTION_SELECT}
                  WHERE t.provider = ${provider}
                    AND (t.provider_subscription_id = ${subscriptionKey}${provider === "revenuecat" ? sql` OR t.store_entitlement_id = ${id}::uuid` : sql``})
                  ORDER BY t.occurred_at DESC, t.id LIMIT 200`)
          ).map(transactionDto)
        : [];

    // The newest provider events about this subscription: whether webhooks are arriving, and what they said.
    const events = subscriptionKey
        ? rowsOf(
              await db.execute(
                  provider === "revenuecat"
                      ? sql`SELECT event_id, event_type, status, detail, processed_at FROM billing_events
                            WHERE provider = 'revenuecat' AND payload_json ->> 'original_transaction_id' = ${subscriptionKey}
                            ORDER BY processed_at DESC LIMIT 8`
                      : sql`SELECT event_id, event_type, status, detail, processed_at FROM billing_events
                            WHERE provider = 'stripe' AND (
                                payload_json #>> '{data,object,id}' = ${subscriptionKey}
                                OR payload_json #>> '{data,object,subscription}' = ${subscriptionKey}
                                OR payload_json #>> '{data,object,parent,subscription_details,subscription}' = ${subscriptionKey})
                            ORDER BY processed_at DESC LIMIT 8`
              )
          ).map((event) => ({
              eventId: event.event_id as string,
              type: event.event_type as string,
              status: event.status as string,
              detail: (event.detail as string | null) ?? null,
              processedAt: toIso(event.processed_at),
          }))
        : [];

    return {
        subscription,
        customer: subscription.user ? { ...subscription.user, accountStatus: userStatus } : null,
        transactions,
        sync: {
            lastSyncedAt: subscription.lastSyncedAt,
            lastSyncSource: subscription.lastSyncSource,
            lastWebhookAt: events[0]?.processedAt ?? null,
            recentEvents: events,
        },
    };
}

/* ------------------------------------------------------------------------------------------------------------- */
/* Analytics                                                                                                      */
/* ------------------------------------------------------------------------------------------------------------- */

const PAYMENT_KINDS_SQL = sql`('initial_purchase', 'renewal', 'purchase')`;

export async function getSummary(db: DB, query: SummaryQuery, stripe: StripeSettings = defaultStripeSettings()) {
    // Subscriptions are a snapshot of now (a date range does not apply to "who is subscribed today").
    const subscriptionConditionsList: SQL[] = [];
    if (query.provider) subscriptionConditionsList.push(sql`o.provider = ${query.provider}`);
    if (query.platform) subscriptionConditionsList.push(sql`o.platform = ${query.platform}`);
    subscriptionConditionsList.push(...sandboxCondition(query.sandbox, "o.is_sandbox"));

    const subs = rowsOf(
        await db.execute(sql`
            SELECT count(*)::int AS total,
                   count(*) FILTER (WHERE o.effective_access)::int AS active,
                   count(*) FILTER (WHERE o.status = 'trialing')::int AS trialing,
                   count(*) FILTER (WHERE o.status = 'cancelled')::int AS cancelled_with_access,
                   count(*) FILTER (WHERE o.status = 'expired')::int AS expired,
                   count(*) FILTER (WHERE o.status = 'refunded')::int AS refunded,
                   count(*) FILTER (WHERE o.status = 'revoked')::int AS revoked,
                   count(*) FILTER (WHERE o.status IN ('billing_issue', 'grace_period'))::int AS billing_issue
            FROM ${subscriptionSource(stripe)} ${whereOf(subscriptionConditionsList)}`)
    )[0] ?? {};

    const breakdown = rowsOf(
        await db.execute(sql`
            SELECT o.provider, o.platform,
                   count(*)::int AS total,
                   count(*) FILTER (WHERE o.effective_access)::int AS active
            FROM ${subscriptionSource(stripe)} ${whereOf(subscriptionConditionsList)}
            GROUP BY o.provider, o.platform ORDER BY o.provider, o.platform`)
    );

    const txConditions: SQL[] = [];
    if (query.provider) txConditions.push(sql`t.provider = ${query.provider}`);
    if (query.platform) txConditions.push(sql`t.platform = ${query.platform}`);
    txConditions.push(...dateRange("t.occurred_at", query.from, query.to));
    txConditions.push(...sandboxCondition(query.sandbox, "t.is_sandbox"));
    const txWhere = whereOf(txConditions);

    // Money is summed per currency. Currencies are never added together or converted.
    const byCurrency = rowsOf(
        await db.execute(sql`
            SELECT t.currency,
                   count(*) FILTER (WHERE t.kind IN ${PAYMENT_KINDS_SQL})::int AS payments,
                   sum(t.amount) FILTER (WHERE t.kind IN ${PAYMENT_KINDS_SQL}) AS gross,
                   count(*) FILTER (WHERE t.kind = 'refund' AND t.status = 'completed')::int AS refunds,
                   sum(t.refund_amount) FILTER (WHERE t.kind = 'refund' AND t.status = 'completed') AS refunded
            FROM billing_transactions t ${txWhere}
            GROUP BY t.currency
            HAVING count(*) FILTER (WHERE t.amount IS NOT NULL OR t.refund_amount IS NOT NULL) > 0
            ORDER BY t.currency NULLS LAST`)
    );

    const totals = rowsOf(
        await db.execute(sql`
            SELECT count(*) FILTER (WHERE t.kind IN ${PAYMENT_KINDS_SQL})::int AS recorded_purchases,
                   count(*) FILTER (WHERE t.kind = 'trial_start')::int AS trials_started,
                   count(*) FILTER (WHERE t.kind IN ${PAYMENT_KINDS_SQL} AND t.amount IS NULL)::int AS purchases_without_amount,
                   count(*) FILTER (WHERE t.kind = 'refund' AND t.status = 'completed')::int AS refunds,
                   count(*) FILTER (WHERE t.kind = 'refund' AND t.status = 'completed' AND t.refund_amount IS NULL)::int AS refunds_without_amount,
                   sum(t.amount_usd) FILTER (WHERE t.kind IN ${PAYMENT_KINDS_SQL}) AS gross_usd,
                   sum(t.amount_usd) FILTER (WHERE t.kind = 'refund' AND t.status = 'completed') AS refunds_usd,
                   sum(t.proceeds_usd) FILTER (WHERE t.kind IN ${PAYMENT_KINDS_SQL}) AS proceeds_usd,
                   count(t.proceeds_usd) FILTER (WHERE t.kind IN ${PAYMENT_KINDS_SQL})::int AS proceeds_reported,
                   count(*) FILTER (WHERE t.kind IN ${PAYMENT_KINDS_SQL} AND t.amount_usd IS NOT NULL)::int AS usd_reported
            FROM billing_transactions t ${txWhere}`)
    )[0] ?? {};

    const num = (value: unknown) => Number(value ?? 0);
    const grossUsd = totals.gross_usd === null || totals.gross_usd === undefined ? null : Number(totals.gross_usd);
    const refundsUsd = totals.refunds_usd === null || totals.refunds_usd === undefined ? 0 : Number(totals.refunds_usd);

    return {
        generatedAt: new Date().toISOString(),
        sandbox: query.sandbox,
        subscriptions: {
            total: num(subs.total),
            active: num(subs.active),
            trialing: num(subs.trialing),
            // Cancelled = auto-renew is off but access continues to the end of the paid period. Not expired.
            cancelledWithAccess: num(subs.cancelled_with_access),
            expired: num(subs.expired),
            refunded: num(subs.refunded),
            revoked: num(subs.revoked),
            billingIssue: num(subs.billing_issue),
            breakdown: breakdown.map((row) => ({
                provider: row.provider as string,
                platform: row.platform as string,
                total: num(row.total),
                active: num(row.active),
            })),
        },
        purchases: {
            recorded: num(totals.recorded_purchases),
            trialsStarted: num(totals.trials_started),
            withoutAmount: num(totals.purchases_without_amount),
        },
        refunds: { recorded: num(totals.refunds), withoutAmount: num(totals.refunds_without_amount) },
        revenue: {
            // Gross = what customers were charged. Refunds are separate. Net = gross minus refunds, per currency.
            byCurrency: byCurrency.map((row) => {
                const gross = row.gross === null ? null : Number(row.gross);
                const refunded = row.refunded === null ? 0 : Number(row.refunded);
                return {
                    currency: (row.currency as string | null) ?? null,
                    payments: num(row.payments),
                    gross: gross === null ? null : trimDecimal(gross.toFixed(4)),
                    refunds: num(row.refunds),
                    refunded: trimDecimal(refunded.toFixed(4)),
                    net: gross === null ? null : trimDecimal((gross - refunded).toFixed(4)),
                };
            }),
            // RevenueCat also reports a USD-normalised price; shown on its own, never mixed with the figures above.
            usd: {
                gross: grossUsd === null ? null : trimDecimal(grossUsd.toFixed(4)),
                refunded: trimDecimal(refundsUsd.toFixed(4)),
                net: grossUsd === null ? null : trimDecimal((grossUsd - refundsUsd).toFixed(4)),
                reportedFor: num(totals.usd_reported),
            },
            // Proceeds exist only where the provider reports a take-home share. This is NOT revenue minus an assumed fee.
            providerReportedProceeds: {
                usd: totals.proceeds_usd === null || totals.proceeds_usd === undefined ? null : trimDecimal(Number(totals.proceeds_usd).toFixed(4)),
                reportedFor: num(totals.proceeds_reported),
                outOf: num(totals.recorded_purchases),
            },
        },
    };
}
