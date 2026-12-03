import { and, eq, sql } from "drizzle-orm";
import { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import z from "zod";

import { BadRequestError, ConflictError, NotFoundError, ServiceUnavailableError } from "@core/errors/http-errors";
import { rcUnmatchedCustomers, type SelectRcBackfillRun } from "@db/schema";
import { AUDIT_ACTIONS, AUDIT_TARGETS, auditActorFromRequest, recordAuditEvent } from "@modules/audit/audit.service";
import {
    createBackfillRun,
    executeBackfill,
    getBackfillStatus,
    type BackfillScope,
} from "@modules/revenuecat/revenuecat.backfill";
import { stripeSettingsFor } from "@modules/stripe/stripe.mode";
import {
    csvFilename,
    csvLine,
    MAX_EXPORT_ROWS,
    SUBSCRIPTION_CSV_HEADERS,
    subscriptionCsvRow,
    TRANSACTION_CSV_HEADERS,
    transactionCsvRow,
} from "./billing.csv";
import {
    countSubscriptions,
    countTransactions,
    getSubscriptionDetail,
    getSummary,
    iterateSubscriptions,
    iterateTransactions,
    listFilterOptions,
    listSubscriptions,
    listTransactions,
    PROVIDERS,
    subscriptionFiltersSchema,
    subscriptionListQuerySchema,
    summaryQuerySchema,
    transactionFiltersSchema,
    transactionListQuerySchema,
    toIso,
    MAX_PAGE_SIZE,
} from "./billing.query";

/**
 * Admin API for "Subscriptions & Purchases". Platform administrators only: every route authorizes on role `admin`.
 * Provider credentials (RevenueCat secret key, Stripe key) stay on the server; nothing returned here contains one.
 *
 * Mounted at /api/v1/admin/billing.
 */

export type BillingAdminRouteOptions = {
    /** How the background backfill is started. Production fires and forgets; tests collect the promise to await it. */
    schedule?: (task: () => Promise<unknown>) => void;
};

const userRefSchema = z.object({ id: z.string().uuid(), name: z.string().nullable(), email: z.string().nullable() });

const subscriptionSchema = z.object({
    provider: z.enum(PROVIDERS),
    id: z.string().uuid(),
    user: userRefSchema.nullable(),
    productId: z.string().nullable(),
    entitlementId: z.string().nullable(),
    platform: z.string(),
    status: z.string(),
    providerStatus: z.string().nullable(),
    hasAccess: z.boolean(),
    purchasedAt: z.string().nullable(),
    expiresAt: z.string().nullable(),
    cancelledAt: z.string().nullable(),
    autoRenewing: z.boolean().nullable(),
    isSandbox: z.boolean(),
    providerCustomerId: z.string().nullable(),
    providerSubscriptionId: z.string().nullable(),
    lastSyncedAt: z.string().nullable(),
    lastSyncSource: z.string().nullable(),
    price: z.string().nullable(),
    currency: z.string().nullable(),
    recordedAt: z.string().nullable(),
});

const transactionSchema = z.object({
    id: z.string().uuid(),
    provider: z.enum(PROVIDERS),
    transactionId: z.string(),
    kind: z.string(),
    status: z.string(),
    user: userRefSchema.nullable(),
    providerCustomerId: z.string().nullable(),
    providerSubscriptionId: z.string().nullable(),
    productId: z.string().nullable(),
    platform: z.string().nullable(),
    isSandbox: z.boolean(),
    amount: z.string().nullable(),
    currency: z.string().nullable(),
    amountUsd: z.string().nullable(),
    proceedsUsd: z.string().nullable(),
    taxPercentage: z.string().nullable(),
    commissionPercentage: z.string().nullable(),
    refund: z
        .object({
            amount: z.string().nullable(),
            refundedAt: z.string().nullable(),
            reason: z.string().nullable(),
            ofTransaction: z.string().nullable(),
        })
        .nullable(),
    occurredAt: z.string().nullable(),
    expiresAt: z.string().nullable(),
    source: z.string(),
});

const paged = <T extends z.ZodTypeAny>(item: T) =>
    z.object({ total: z.number().int(), page: z.number().int(), pageSize: z.number().int(), items: z.array(item) });

const runSchema = z.object({
    id: z.string().uuid(),
    status: z.string(),
    scope: z.string(),
    triggeredByEmail: z.string().nullable(),
    startedAt: z.string(),
    finishedAt: z.string().nullable(),
    usersConsidered: z.number().int(),
    customersFetched: z.number().int(),
    subscriptionsApplied: z.number().int(),
    transactionsRecorded: z.number().int(),
    unmatchedRecorded: z.number().int(),
    errorCount: z.number().int(),
    lastError: z.string().nullable(),
});

const unmatchedSchema = z.object({
    id: z.string().uuid(),
    rcAppUserId: z.string(),
    reason: z.string(),
    status: z.string(),
    source: z.string(),
    productId: z.string().nullable(),
    eventsCount: z.number().int(),
    firstSeenAt: z.string(),
    lastSeenAt: z.string(),
    reviewNote: z.string().nullable(),
    reviewedAt: z.string().nullable(),
    purchaseStatus: z.string().nullable(),
    purchaseExpiresAt: z.string().nullable(),
});

function runDto(run: SelectRcBackfillRun | null) {
    if (!run) return null;
    return {
        id: run.id,
        status: run.status,
        scope: run.scope,
        triggeredByEmail: run.triggeredByEmail,
        startedAt: run.startedAt.toISOString(),
        finishedAt: toIso(run.finishedAt),
        usersConsidered: run.usersConsidered,
        customersFetched: run.customersFetched,
        subscriptionsApplied: run.subscriptionsApplied,
        transactionsRecorded: run.transactionsRecorded,
        unmatchedRecorded: run.unmatchedRecorded,
        errorCount: run.errorCount,
        lastError: run.lastError,
    };
}

export const billingAdminRoutes: FastifyPluginAsyncZod<BillingAdminRouteOptions> = async (app, options) => {
    const adminOnly = { preHandler: app.authorize(["admin"]) };
    const schedule = options.schedule ?? ((task: () => Promise<unknown>) => void task());

    /* ----------------------------------------------------------------------------------------------- summary */

    app.get(
        "/summary",
        {
            ...adminOnly,
            schema: { summary: "Subscription and purchase analytics", querystring: summaryQuerySchema },
        },
        async (req) => getSummary(app.db, req.query, stripeSettingsFor(app))
    );

    app.get("/filters", { ...adminOnly, schema: { summary: "Values for the filter dropdowns" } }, async () => listFilterOptions(app.db));

    /* --------------------------------------------------------------------------------------- subscriptions */

    app.get(
        "/subscriptions",
        {
            ...adminOnly,
            schema: {
                summary: "List subscriptions across providers (server-side filter, sort, pagination)",
                querystring: subscriptionListQuerySchema,
                response: { 200: paged(subscriptionSchema) },
            },
        },
        async (req) => listSubscriptions(app.db, req.query, stripeSettingsFor(app))
    );

    app.get(
        "/subscriptions/export",
        {
            ...adminOnly,
            schema: { summary: "CSV of the subscriptions matching the filters", querystring: subscriptionFiltersSchema },
        },
        async (req, reply) => {
            const filters = req.query;
            const total = await countSubscriptions(app.db, filters);
            if (total > MAX_EXPORT_ROWS) {
                throw new BadRequestError(`This export would contain ${total} rows; the limit is ${MAX_EXPORT_ROWS}. Narrow the filters and try again.`);
            }
            // The export is audited BEFORE any data leaves: an unlogged download of customer data must not be possible.
            await recordAuditEvent(app.db, req.log, {
                action: AUDIT_ACTIONS.BILLING_EXPORT_DOWNLOADED,
                actor: auditActorFromRequest(req),
                target: { type: AUDIT_TARGETS.BILLING, label: "subscriptions" },
                metadata: { kind: "subscriptions", rows: total, filters: summarizeFilters(filters) },
                throwOnFailure: true,
            });

            const lines = [csvLine(SUBSCRIPTION_CSV_HEADERS)];
            for await (const page of iterateSubscriptions(app.db, filters, undefined, stripeSettingsFor(app))) {
                for (const item of page) lines.push(csvLine(subscriptionCsvRow(item)));
            }
            return sendCsv(reply, csvFilename("subscriptions"), lines);
        }
    );

    app.get(
        "/subscriptions/:provider/:id",
        {
            ...adminOnly,
            schema: {
                summary: "One subscription with its customer, transactions and sync status",
                params: z.object({ provider: z.enum(PROVIDERS), id: z.string().uuid() }),
            },
        },
        async (req) => {
            const detail = await getSubscriptionDetail(app.db, req.params.provider, req.params.id, stripeSettingsFor(app));
            if (!detail) throw new NotFoundError("Subscription not found");
            return detail;
        }
    );

    /* -------------------------------------------------------------------------------------- transactions */

    app.get(
        "/transactions",
        {
            ...adminOnly,
            schema: {
                summary: "List transactions (payments, renewals, refunds) across providers",
                querystring: transactionListQuerySchema,
                response: { 200: paged(transactionSchema) },
            },
        },
        async (req) => listTransactions(app.db, req.query)
    );

    app.get(
        "/transactions/export",
        {
            ...adminOnly,
            schema: { summary: "CSV of the transactions matching the filters", querystring: transactionFiltersSchema },
        },
        async (req, reply) => {
            const filters = req.query;
            const total = await countTransactions(app.db, filters);
            if (total > MAX_EXPORT_ROWS) {
                throw new BadRequestError(`This export would contain ${total} rows; the limit is ${MAX_EXPORT_ROWS}. Narrow the filters and try again.`);
            }
            await recordAuditEvent(app.db, req.log, {
                action: AUDIT_ACTIONS.BILLING_EXPORT_DOWNLOADED,
                actor: auditActorFromRequest(req),
                target: { type: AUDIT_TARGETS.BILLING, label: "transactions" },
                metadata: { kind: "transactions", rows: total, filters: summarizeFilters(filters) },
                throwOnFailure: true,
            });

            const lines = [csvLine(TRANSACTION_CSV_HEADERS)];
            for await (const page of iterateTransactions(app.db, filters)) {
                for (const item of page) lines.push(csvLine(transactionCsvRow(item)));
            }
            return sendCsv(reply, csvFilename("transactions"), lines);
        }
    );

    /* ------------------------------------------------------------------------------ RevenueCat backfill */

    app.get(
        "/revenuecat/backfill",
        {
            ...adminOnly,
            schema: {
                summary: "Historical RevenueCat backfill status and last sync time",
                response: {
                    200: z.object({
                        configured: z.boolean(),
                        running: runSchema.nullable(),
                        latest: runSchema.nullable(),
                        lastSuccessful: runSchema.nullable(),
                        lastSuccessfulAt: z.string().nullable(),
                        recent: z.array(runSchema),
                        unmatched: z.object({ open: z.number().int(), total: z.number().int() }),
                    }),
                },
            },
        },
        async () => {
            const status = await getBackfillStatus(app.db);
            return {
                configured: app.revenueCat.isConfigured(),
                running: runDto(status.running),
                latest: runDto(status.latest),
                lastSuccessful: runDto(status.lastSuccessful),
                lastSuccessfulAt: toIso(status.lastSuccessful?.finishedAt ?? null),
                recent: status.recent.map((run) => runDto(run)!),
                unmatched: status.unmatched,
            };
        }
    );

    app.post(
        "/revenuecat/backfill",
        {
            ...adminOnly,
            config: { rateLimit: { max: 6, timeWindow: "1 minute" } },
            schema: {
                summary: "Start a historical RevenueCat backfill (runs in the background)",
                body: z.object({
                    scope: z.enum(["known_users", "all_users"]).default("known_users"),
                    // all_users makes RevenueCat create an empty customer for every account it has not seen: say so explicitly.
                    confirmAllUsers: z.boolean().optional(),
                }),
                response: { 202: z.object({ run: runSchema }) },
            },
        },
        async (req, reply) => {
            const scope: BackfillScope = req.body.scope;
            if (!app.revenueCat.isConfigured()) {
                throw new ServiceUnavailableError(
                    "REVENUECAT_NOT_CONFIGURED",
                    "RevenueCat verification is not configured on the server (REVENUECAT_SECRET_API_KEY), so no backfill can run."
                );
            }
            if (scope === "all_users" && req.body.confirmAllUsers !== true) {
                throw new BadRequestError("Reading every account creates an empty customer in RevenueCat for each one it has not seen. Confirm to continue.");
            }

            const actor = auditActorFromRequest(req);
            const started = await app.db.transaction(async (tx) => {
                const result = await createBackfillRun(tx, { scope, actor });
                if (result.created) {
                    // Logged in the same transaction: a backfill that could not be recorded does not start.
                    await recordAuditEvent(tx, req.log, {
                        action: AUDIT_ACTIONS.BILLING_BACKFILL_STARTED,
                        actor,
                        target: { type: AUDIT_TARGETS.BILLING, id: result.run.id, label: "RevenueCat backfill" },
                        metadata: { scope },
                        throwOnFailure: true,
                    });
                }
                return result;
            });

            if (!started.created) {
                throw new ConflictError("A RevenueCat backfill is already running.", { runId: started.running?.id ?? null });
            }

            const run = started.run;
            schedule(async () => {
                const finished = await executeBackfill({ db: app.db, log: app.log, verifier: app.revenueCat }, run.id, scope);
                await recordAuditEvent(app.db, app.log, {
                    action: AUDIT_ACTIONS.BILLING_BACKFILL_COMPLETED,
                    actor,
                    target: { type: AUDIT_TARGETS.BILLING, id: run.id, label: "RevenueCat backfill" },
                    result: finished.status === "failed" ? "failure" : "success",
                    metadata: {
                        scope,
                        status: finished.status,
                        customersFetched: finished.customersFetched,
                        subscriptionsApplied: finished.subscriptionsApplied,
                        transactionsRecorded: finished.transactionsRecorded,
                        unmatchedRecorded: finished.unmatchedRecorded,
                        errorCount: finished.errorCount,
                    },
                });
            });

            return reply.status(202).send({ run: runDto(run)! });
        }
    );

    /* -------------------------------------------------------------------------- unmatched RevenueCat customers */

    app.get(
        "/revenuecat/unmatched",
        {
            ...adminOnly,
            schema: {
                summary: "RevenueCat customers that could not be matched to a HealthAge account",
                querystring: z.object({
                    status: z.enum(["open", "reviewed", "ignored", "matched"]).optional(),
                    page: z.coerce.number().int().min(1).max(100_000).default(1),
                    pageSize: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(25),
                }),
                response: { 200: paged(unmatchedSchema) },
            },
        },
        async (req) => {
            const { status, page, pageSize } = req.query;
            const where = status ? sql`WHERE c.status = ${status}` : sql``;
            const [count, rows] = await Promise.all([
                app.db.execute(sql`SELECT count(*)::int AS total FROM rc_unmatched_customers c ${where}`),
                app.db.execute(sql`
                    SELECT c.*, se.status AS purchase_status, GREATEST(se.expires_at, se.grace_period_expires_at) AS purchase_expires_at
                    FROM rc_unmatched_customers c LEFT JOIN store_entitlements se ON se.id = c.store_entitlement_id
                    ${where} ORDER BY c.last_seen_at DESC, c.id LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`),
            ]);
            const list = (rows as unknown as { rows: Array<Record<string, any>> }).rows;
            return {
                total: Number((count as unknown as { rows: Array<{ total: number }> }).rows[0]?.total ?? 0),
                page,
                pageSize,
                items: list.map((row) => ({
                    id: row.id as string,
                    rcAppUserId: row.rc_app_user_id as string,
                    reason: row.reason as string,
                    status: row.status as string,
                    source: row.source as string,
                    productId: (row.product_id as string | null) ?? null,
                    eventsCount: Number(row.events_count),
                    firstSeenAt: toIso(row.first_seen_at)!,
                    lastSeenAt: toIso(row.last_seen_at)!,
                    reviewNote: (row.review_note as string | null) ?? null,
                    reviewedAt: toIso(row.reviewed_at),
                    purchaseStatus: (row.purchase_status as string | null) ?? null,
                    purchaseExpiresAt: toIso(row.purchase_expires_at),
                })),
            };
        }
    );

    app.patch(
        "/revenuecat/unmatched/:id",
        {
            ...adminOnly,
            schema: {
                summary: "Mark an unmatched RevenueCat customer as reviewed or ignored (never assigns a purchase to an account)",
                params: z.object({ id: z.string().uuid() }),
                body: z.object({
                    status: z.enum(["open", "reviewed", "ignored"]),
                    note: z.string().trim().max(500).optional(),
                }),
            },
        },
        async (req) => {
            const actor = auditActorFromRequest(req);
            const [updated] = await app.db
                .update(rcUnmatchedCustomers)
                .set({
                    status: req.body.status,
                    reviewNote: req.body.note ?? null,
                    reviewedByUserId: actor?.id ?? null,
                    reviewedAt: req.body.status === "open" ? null : new Date(),
                    updatedAt: new Date(),
                })
                // A matched customer is a fact (its purchase was attached to an account); it is not re-labelled by hand.
                .where(and(eq(rcUnmatchedCustomers.id, req.params.id), sql`${rcUnmatchedCustomers.status} <> 'matched'`))
                .returning({ id: rcUnmatchedCustomers.id, status: rcUnmatchedCustomers.status, rcAppUserId: rcUnmatchedCustomers.rcAppUserId });
            if (!updated) throw new NotFoundError("Unmatched customer not found, or already matched to an account");

            await recordAuditEvent(app.db, req.log, {
                action: AUDIT_ACTIONS.BILLING_UNMATCHED_REVIEWED,
                actor,
                target: { type: AUDIT_TARGETS.BILLING, id: updated.id, label: "Unmatched RevenueCat customer" },
                metadata: { status: updated.status, hasNote: Boolean(req.body.note) },
                throwOnFailure: true,
            });
            return { id: updated.id, status: updated.status };
        }
    );
};

function sendCsv(reply: { header: (name: string, value: string) => unknown; send: (payload: string) => unknown }, filename: string, lines: string[]) {
    reply.header("content-type", "text/csv; charset=utf-8");
    reply.header("content-disposition", `attachment; filename="${filename}"`);
    reply.header("cache-control", "no-store");
    return reply.send(lines.join("\r\n") + "\r\n");
}

/** Which filters an export used, for the audit trail. Values the admin typed are kept; nothing else is. */
function summarizeFilters(filters: object): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(filters)) {
        if (typeof value === "string" && value !== "") out[key] = value.length > 120 ? value.slice(0, 120) : value;
    }
    return out;
}
