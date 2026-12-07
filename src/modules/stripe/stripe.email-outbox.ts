/**
 * Durable outbox for the Stripe subscription confirmation email (table `stripe_email_outbox`, migration 0015).
 *
 * The row is written inside the webhook's transaction, next to the paid invoice and subscription state it confirms, in
 * its own SAVEPOINT: a problem with the email can never fail the payment or the Pro entitlement.
 *
 *   (queued) pending ──claim──▶ processing ──send ok──▶ sent
 *               ▲                    │
 *               └─ temporary failure ┤  (exponential backoff, then try again)
 *                  anything else, or out of attempts ──▶ abandoned
 *
 * It follows the Shopify purchase email outbox (modules/shopify/shopify.email-outbox.ts) but shares no table with it:
 *
 *  - One invoice, one email of each type: (stripe_invoice_id, email_type) is unique.
 *  - A claim is ONE row taken with `FOR UPDATE SKIP LOCKED` and held as a lease, so concurrent workers never share an
 *    email, and a worker that dies is recovered when its lease passes. A claim counts as an attempt.
 *  - A failure is retried only when the message provably did not reach the mail server. A refused login or sender is
 *    also retried (it is the server's configuration that is wrong, not this email) and raises its own alert.
 *  - A result that could not be written is remembered in this process, so the email is recorded later, not sent twice.
 *    Delivery is at-least-once: a duplicate needs the process to die between the server accepting and the row saying so.
 *  - A subscription refunded, disputed or cancelled before the email went out is not told that Pro is active.
 */
import { eq, and, sql } from "drizzle-orm";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import type Stripe from "stripe";
import z from "zod";

import { env } from "@config/env";
import { stripeEmailOutbox, users } from "@db/schema";

import { isMailbox } from "../../core/email/email-document";
import { minorToMajor, normalizeCurrency, trimDecimal } from "../billing-admin/billing.money";
// The SMTP plumbing is shared with the Shopify emails on purpose (same server, login, timeouts and failure analysis).
import {
    SmtpSendWatchdogError,
    classifySmtpFailure,
    createPurchaseSmtpTransport,
    formatErrorNote,
    maskEmailForLog,
    summarizeEmailError,
    type EmailErrorSummary,
    type ShopifyPurchaseEmailSendDeps,
    type SmtpFailureClass,
} from "../shopify/shopify.email-delivery";
import { inferWorkspaceDisplayName } from "../workspace/workspace.email";
import { buildStripePurchaseEmail, type StripeEmailType, type StripePurchaseEmailContent } from "./stripe.purchase-email";

/** Attempts per email, the first send included. */
export const STRIPE_EMAIL_MAX_ATTEMPTS = 8;
export const STRIPE_EMAIL_LEASE_MS = 5 * 60_000;
/** The wait after a failed attempt: 1 min, doubling, capped at 1 hour. */
const BACKOFF_BASE_MS = 60_000;
const BACKOFF_CAP_MS = 60 * 60_000;
export const STRIPE_EMAIL_WORKER_INTERVAL_MS = 30_000;
const WORKER_INITIAL_DELAY_MS = 5_000;
const WORKER_BATCH_LIMIT = 25;
const DB_TIMEOUT_MS = 25_000;
const COMPLETION_RETRY_DELAYS_MS: readonly number[] = [250, 500, 1_000, 2_000, 4_000, 8_000, 15_000, 15_000];
/** Short, because the Shopify worker also waits on shutdown and Docker allows 40 s in all. The lease recovers the rest. */
export const STRIPE_EMAIL_SHUTDOWN_GRACE_MS = 10_000;
const SEND_TIMEOUT_MS = 120_000;
const ALERT_INTERVAL_MS = 60 * 60_000;
const OVERDUE_AFTER_MS = 30 * 60_000;
const ABANDONED_REPORT_WINDOW_MS = 7 * 24 * 60 * 60_000;

/** The stable `alert` field on the log lines that should reach a person. */
export const STRIPE_EMAIL_ALERT = {
    abandoned: "stripe_email_abandoned",
    unrecorded: "stripe_email_unrecorded",
    attention: "stripe_email_attention",
    notQueued: "stripe_email_not_queued",
    configuration: "stripe_email_smtp_configuration",
} as const;

/** An abandoned row whose note starts with this is not a failure: no email is owed any more. */
const SKIPPED_NOTE_PREFIX = "Skipped:";

export function stripeEmailBackoffMs(failedAttempts: number): number {
    return Math.min(BACKOFF_BASE_MS * 2 ** Math.max(failedAttempts - 1, 0), BACKOFF_CAP_MS);
}

type Db = FastifyInstance["db"];
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type StripeOutboxDb = Pick<Db, "update" | "execute">;

const payloadSchema = z.object({
    customerName: z.string(),
    planName: z.string().min(1),
    amount: z.string().min(1),
    currency: z.string().length(3),
    purchaseDate: z.string().min(10),
    expiryDate: z.string().nullable(),
});

// ---------------------------------------------------------------------------
// Enqueue: called INSIDE the webhook transaction
// ---------------------------------------------------------------------------

/** The only invoices that are confirmed. Anything else (plan changes, manual invoices, ...) is not. */
const EMAIL_TYPE_BY_BILLING_REASON: Record<string, StripeEmailType> = {
    subscription_create: "purchase_confirmation",
    subscription_cycle: "renewal_confirmation",
};

type InvoiceFacts = {
    id?: unknown;
    billing_reason?: unknown;
    amount_paid?: unknown;
    currency?: unknown;
    created?: unknown;
    status_transitions?: { paid_at?: unknown } | null;
    lines?: { data?: Array<{ period?: { end?: unknown } | null }> } | null;
};

const isoFromSeconds = (value: unknown): string | null =>
    typeof value === "number" && Number.isFinite(value) ? new Date(value * 1000).toISOString() : null;

/** 4900 USD -> "49.00"; 500 JPY -> "500". */
function displayAmount(minor: number, currency: string): string | null {
    const major = minorToMajor(minor, currency);
    if (major === null) return null;
    const usual = new Intl.NumberFormat("en-US", { style: "currency", currency }).resolvedOptions().minimumFractionDigits ?? 2;
    const needed = trimDecimal(major)?.split(".")[1]?.length ?? 0;
    return Number(major).toFixed(Math.max(usual, needed));
}

function planNameOf(subscription: Stripe.Subscription): string {
    const recurring = subscription.items?.data?.[0]?.price?.recurring;
    if (!recurring) return "HealthAge Pro";
    const { interval, interval_count: every } = recurring;
    if (every === 1 && interval === "year") return "HealthAge Pro (Annual)";
    if (every === 1 && interval === "month") return "HealthAge Pro (Monthly)";
    return `HealthAge Pro (every ${every} ${interval}s)`;
}

export type StripeEmailRequest = {
    /** The account the payment was applied to (from the stored customer binding, never from the event alone). */
    userId: string;
    /** The invoice of an `invoice.paid` event. */
    invoice: unknown;
    subscription: Stripe.Subscription;
    currentPeriodEnd: Date | null;
};

/** Returns true when a new email is now queued. */
export async function queueStripeConfirmationEmail(
    db: Pick<Db, "select" | "insert">,
    log: FastifyBaseLogger,
    request: StripeEmailRequest
): Promise<boolean> {
    const invoice = (request.invoice ?? {}) as InvoiceFacts;
    const emailType = typeof invoice.billing_reason === "string" ? EMAIL_TYPE_BY_BILLING_REASON[invoice.billing_reason] : undefined;
    if (!emailType || typeof invoice.id !== "string") return false;
    // Nothing was charged (a trial, or credit covered it): there is no payment to confirm.
    if (typeof invoice.amount_paid !== "number" || invoice.amount_paid <= 0) return false;

    const context = { stripeInvoiceId: invoice.id, emailType };
    const currency = normalizeCurrency(invoice.currency);
    const amount = currency ? displayAmount(invoice.amount_paid, currency) : null;

    const [account] = await db.select({ email: users.email, name: users.name }).from(users).where(eq(users.id, request.userId)).limit(1);
    const recipient = account?.email?.trim() ?? "";
    if (!account || !isMailbox(recipient)) {
        log.error({ ...context, alert: STRIPE_EMAIL_ALERT.notQueued, reason: "no_usable_account_email" }, "Stripe confirmation email not queued: the account has no usable email address");
        return false;
    }

    const periodEnds = (invoice.lines?.data ?? []).map((line) => line.period?.end).filter((end): end is number => typeof end === "number");
    const payload = payloadSchema.safeParse({
        customerName: inferWorkspaceDisplayName(recipient, account.name),
        planName: planNameOf(request.subscription),
        amount,
        currency,
        purchaseDate: isoFromSeconds(invoice.status_transitions?.paid_at) ?? isoFromSeconds(invoice.created) ?? new Date().toISOString(),
        expiryDate: periodEnds.length > 0 ? isoFromSeconds(Math.max(...periodEnds)) : (request.currentPeriodEnd?.toISOString() ?? null),
    });
    if (!payload.success) {
        log.error(
            { ...context, alert: STRIPE_EMAIL_ALERT.notQueued, reason: "invalid_content", fields: payload.error.issues.map((issue) => issue.path.join(".")) },
            "Stripe confirmation email not queued: its content failed validation"
        );
        return false;
    }

    const queued = await db
        .insert(stripeEmailOutbox)
        .values({
            userId: request.userId,
            recipientEmail: recipient,
            stripeInvoiceId: invoice.id,
            stripeSubscriptionId: request.subscription.id,
            emailType,
            payloadJson: payload.data,
            status: "pending",
            nextAttemptAt: new Date(),
        })
        .onConflictDoNothing({ target: [stripeEmailOutbox.stripeInvoiceId, stripeEmailOutbox.emailType] })
        .returning({ id: stripeEmailOutbox.id });

    if (queued.length === 0) return false;
    log.info({ ...context, recipient: maskEmailForLog(recipient) }, "Queued Stripe confirmation email");
    return true;
}

/**
 * Queues within the caller's transaction without being able to fail it: a savepoint confines any error to the email.
 * The row commits or rolls back with the payment it confirms.
 */
export async function queueStripeConfirmationEmailSafely(tx: Tx, log: FastifyBaseLogger, request: StripeEmailRequest): Promise<void> {
    try {
        await tx.transaction(async (savepoint) => {
            await queueStripeConfirmationEmail(savepoint, log, request);
        });
    } catch (error) {
        // The cause is the database's own message. The wrapper's message repeats the query's values, email address included.
        const cause = (error as { cause?: unknown } | null)?.cause ?? error;
        log.error(
            { alert: STRIPE_EMAIL_ALERT.notQueued, stripeInvoiceId: (request.invoice as InvoiceFacts | null)?.id, err: summarizeEmailError(cause) },
            "Stripe confirmation email could not be queued; the payment was processed normally and this email will not be sent automatically"
        );
    }
}

// ---------------------------------------------------------------------------
// One send attempt
// ---------------------------------------------------------------------------

/** The email with this environment's store links and support address (unset values mean the published defaults). */
export function getStripePurchaseEmailContent(email: StripePurchaseEmailContent) {
    return buildStripePurchaseEmail({
        ...email,
        storeUrls: {
            android: env.HEALTHAGE_ANDROID_URL,
            ios: env.HEALTHAGE_IOS_URL,
            windows: env.HEALTHAGE_WINDOWS_URL,
            macos: env.HEALTHAGE_MACOS_URL,
        },
        supportEmail: env.HEALTHAGE_SUPPORT_EMAIL,
    });
}

const AUTH_REPLY_CODES = new Set([530, 534, 535, 538]);

/** A refused login or sender. Both happen before any message is sent. */
export function isSmtpConfigurationError(error: unknown): boolean {
    const shape = (error ?? {}) as { code?: unknown; command?: unknown; responseCode?: unknown };
    return shape.code === "EAUTH" || shape.command === "MAIL FROM" || (typeof shape.responseCode === "number" && AUTH_REPLY_CODES.has(shape.responseCode));
}

export function classifyStripeEmailFailure(error: unknown): SmtpFailureClass {
    return isSmtpConfigurationError(error) ? "retry" : classifySmtpFailure(error);
}

type SendResult = { ok: true } | { ok: false; failure: SmtpFailureClass; configuration: boolean; error: EmailErrorSummary };

async function attemptSend(email: StripePurchaseEmailContent, deps: StripeEmailOutboxDeps): Promise<SendResult> {
    let timer: NodeJS.Timeout | undefined;
    try {
        let content: { subject: string; text: string; html: string };
        try {
            content = getStripePurchaseEmailContent(email);
        } catch (error) {
            return { ok: false, failure: "rejected", configuration: false, error: summarizeEmailError(error) };
        }
        const transport = (deps.createTransport ?? createPurchaseSmtpTransport)();
        const timeoutMs = deps.sendTimeoutMs ?? SEND_TIMEOUT_MS;
        const watchdog = new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new SmtpSendWatchdogError(timeoutMs)), timeoutMs);
        });
        await Promise.race([
            transport.sendMail({ from: env.EMAIL_FROM ?? env.SMTP_USER, to: email.recipientEmail, subject: content.subject, text: content.text, html: content.html }),
            watchdog,
        ]);
        return { ok: true };
    } catch (error) {
        return { ok: false, failure: classifyStripeEmailFailure(error), configuration: isSmtpConfigurationError(error), error: summarizeEmailError(error) };
    } finally {
        if (timer) clearTimeout(timer);
    }
}

// ---------------------------------------------------------------------------
// Claim and completion
// ---------------------------------------------------------------------------

type UnrecordedOutcome = { kind: "sent" } | { kind: "abandoned"; note: string };

export type StripeEmailOutboxDeps = ShopifyPurchaseEmailSendDeps & {
    /** The clock. Tests move it to step through backoffs and lease expiry. */
    now?: () => Date;
    maxAttempts?: number;
    sleep?: (ms: number) => Promise<void>;
    /** Where results that could not be written are remembered. Defaults to a process-wide map. */
    unrecordedOutcomes?: Map<string, UnrecordedOutcome>;
};

const sharedUnrecordedOutcomes = new Map<string, UnrecordedOutcome>();

export type ClaimedStripeEmail = {
    id: string;
    stripeInvoiceId: string;
    emailType: string;
    recipientEmail: string;
    payload: unknown;
    attempt: number;
    leaseUntil: Date;
    /** The subscription as stored at the moment of the claim. */
    subscriptionStatus: string | null;
    providerStatus: string | null;
};

const iso = (date: Date) => sql`${date.toISOString()}::timestamptz`;

/** node-postgres has no query timeout of its own: without a deadline one dead connection could stall the worker. */
function guarded<T>(label: string, call: () => PromiseLike<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Database call "${label}" took longer than ${DB_TIMEOUT_MS} ms`)), DB_TIMEOUT_MS);
    });
    // A call that throws at once must still clear the timer, or its deadline would later reject with nobody listening.
    const started = new Promise<T>((resolve) => resolve(call()));
    return Promise.race([started, deadline]).finally(() => {
        if (timer) clearTimeout(timer);
    });
}

/** The next email that is due: `pending` and its time has come, or `processing` with a lease that ran out. */
export async function claimNextStripeEmail(
    db: Pick<Db, "execute">,
    options: { now: Date; maxAttempts: number }
): Promise<ClaimedStripeEmail | null> {
    const leaseUntil = new Date(options.now.getTime() + STRIPE_EMAIL_LEASE_MS);
    const result = (await guarded("claim", () =>
        db.execute(sql`
        UPDATE stripe_email_outbox AS o
        SET status = 'processing', attempts = o.attempts + 1, locked_until = ${iso(leaseUntil)}, updated_at = ${iso(options.now)}
        WHERE o.id = (
            SELECT id FROM stripe_email_outbox
            WHERE attempts < ${options.maxAttempts}
              AND ((status = 'pending' AND next_attempt_at <= ${iso(options.now)})
                OR (status = 'processing' AND locked_until < ${iso(options.now)}))
            ORDER BY next_attempt_at NULLS LAST, created_at
            LIMIT 1
            FOR UPDATE SKIP LOCKED
        )
        RETURNING o.id, o.stripe_invoice_id, o.email_type, o.recipient_email, o.payload_json, o.attempts,
            (SELECT s.status FROM stripe_subscriptions s WHERE s.stripe_subscription_id = o.stripe_subscription_id) AS subscription_status,
            (SELECT s.provider_status FROM stripe_subscriptions s WHERE s.stripe_subscription_id = o.stripe_subscription_id) AS provider_status
    `)
    )) as unknown as { rows: Array<Record<string, unknown>> };

    const row = result.rows[0];
    if (!row) return null;
    return {
        id: String(row.id),
        stripeInvoiceId: String(row.stripe_invoice_id),
        emailType: String(row.email_type),
        recipientEmail: String(row.recipient_email),
        payload: row.payload_json,
        attempt: Number(row.attempts),
        leaseUntil,
        subscriptionStatus: row.subscription_status === null ? null : String(row.subscription_status),
        providerStatus: row.provider_status === null ? null : String(row.provider_status),
    };
}

/** Applies a result only while this worker still holds its lease. */
async function complete(
    db: Pick<Db, "update">,
    claim: ClaimedStripeEmail,
    now: Date,
    set: { status: "sent" | "pending" | "abandoned"; sentAt?: Date; nextAttemptAt?: Date | null; lastError: string | null }
): Promise<boolean> {
    const rows = await guarded(`record ${set.status}`, () =>
        db
            .update(stripeEmailOutbox)
            .set({ nextAttemptAt: null, ...set, lastError: set.lastError?.slice(0, 400) ?? null, lockedUntil: null, updatedAt: now })
            .where(and(eq(stripeEmailOutbox.id, claim.id), eq(stripeEmailOutbox.status, "processing"), eq(stripeEmailOutbox.lockedUntil, claim.leaseUntil)))
            .returning({ id: stripeEmailOutbox.id })
    );
    return rows.length === 1;
}

/**
 * Writes a result, retrying a briefly unavailable database, never past the lease. True: written. False: refused because
 * this worker no longer holds the lease. Null: the database could not be written to.
 */
async function record(write: () => Promise<boolean>, claim: ClaimedStripeEmail, deps: StripeEmailOutboxDeps): Promise<boolean | null> {
    const clock = deps.now ?? (() => new Date());
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    for (let retry = 0; ; retry += 1) {
        try {
            return await write();
        } catch {
            const delay = COMPLETION_RETRY_DELAYS_MS[retry];
            if (delay === undefined || clock().getTime() + delay >= claim.leaseUntil.getTime()) return null;
            await sleep(delay);
        }
    }
}

// ---------------------------------------------------------------------------
// Process one claim
// ---------------------------------------------------------------------------

export type StripeEmailOutcome = "sent" | "retry_scheduled" | "abandoned" | "skipped" | "lost_lease" | "unrecorded";

/** Sends one claimed email and records the result. Never throws on an email or database problem. */
export async function processClaimedStripeEmail(
    db: Pick<Db, "update">,
    log: FastifyBaseLogger,
    claim: ClaimedStripeEmail,
    deps: StripeEmailOutboxDeps = {}
): Promise<StripeEmailOutcome> {
    const clock = deps.now ?? (() => new Date());
    const maxAttempts = deps.maxAttempts ?? STRIPE_EMAIL_MAX_ATTEMPTS;
    const memory = deps.unrecordedOutcomes ?? sharedUnrecordedOutcomes;
    const context = { stripeInvoiceId: claim.stripeInvoiceId, emailType: claim.emailType, attempt: claim.attempt, maxAttempts };

    const save = async (outcome: StripeEmailOutcome, set: Parameters<typeof complete>[3]): Promise<StripeEmailOutcome> => {
        const held = await record(() => complete(db, claim, clock(), set), claim, deps);
        if (held !== null) return held ? outcome : "lost_lease";
        // What must not be repeated is remembered, so that a reclaim records it instead of sending again.
        if (set.status === "sent") memory.set(claim.id, { kind: "sent" });
        else if (set.status === "abandoned") memory.set(claim.id, { kind: "abandoned", note: set.lastError ?? "" });
        log.error({ ...context, alert: STRIPE_EMAIL_ALERT.unrecorded, result: set.status }, "Could not record the result of a Stripe confirmation email");
        return "unrecorded";
    };
    const abandon = (note: string, outcome: StripeEmailOutcome = "abandoned") => save(outcome, { status: "abandoned", lastError: note });
    const retryLater = (note: string) => {
        const next = new Date(clock().getTime() + stripeEmailBackoffMs(claim.attempt));
        return save("retry_scheduled", { status: "pending", nextAttemptAt: next, lastError: note });
    };

    const earlier = memory.get(claim.id);
    if (earlier) {
        const outcome =
            earlier.kind === "sent" ? await save("sent", { status: "sent", sentAt: clock(), lastError: null }) : await abandon(earlier.note);
        if (outcome !== "unrecorded") memory.delete(claim.id);
        return outcome;
    }

    const snapshot = payloadSchema.safeParse(claim.payload);
    if (!snapshot.success) {
        log.error({ ...context, alert: STRIPE_EMAIL_ALERT.abandoned, reason: "invalid_snapshot" }, "Stripe confirmation email abandoned: the stored content is invalid");
        return abandon("The stored email content is invalid");
    }

    // Do not say "Pro is active" when it no longer is.
    const ended =
        claim.providerStatus === "refunded" || claim.providerStatus === "disputed"
            ? `the payment was ${claim.providerStatus}`
            : claim.subscriptionStatus === "canceled" || claim.subscriptionStatus === "incomplete_expired"
              ? "the subscription ended"
              : null;
    if (ended) {
        log.warn({ ...context, reason: ended }, "Stripe confirmation email skipped");
        return abandon(`${SKIPPED_NOTE_PREFIX} ${ended} before the confirmation was sent`, "skipped");
    }
    if (claim.subscriptionStatus !== "active" && claim.subscriptionStatus !== "trialing") {
        const note = `the subscription is not active (${claim.subscriptionStatus ?? "unknown"})`;
        if (claim.attempt < maxAttempts) return retryLater(`Waiting: ${note}`);
        log.warn({ ...context, reason: note }, "Stripe confirmation email skipped");
        return abandon(`${SKIPPED_NOTE_PREFIX} ${note}`, "skipped");
    }

    // A worker that stalled may find its lease over: another one may own this email now.
    if (clock().getTime() >= claim.leaseUntil.getTime()) return "lost_lease";

    const result = await attemptSend({ ...snapshot.data, emailType: claim.emailType as StripeEmailType, recipientEmail: claim.recipientEmail }, deps);
    const recipient = maskEmailForLog(claim.recipientEmail);

    if (result.ok) {
        const outcome = await save("sent", { status: "sent", sentAt: clock(), lastError: null });
        log.info({ ...context, recipient }, "Sent Stripe confirmation email");
        return outcome;
    }

    const note = formatErrorNote(result.error);
    if (result.configuration) {
        log.error({ ...context, alert: STRIPE_EMAIL_ALERT.configuration, err: result.error }, "The mail server refused the login or the sender: check the SMTP settings and EMAIL_FROM");
    }
    if (result.failure === "retry" && claim.attempt < maxAttempts) {
        log.warn({ ...context, recipient, err: result.error }, "Temporary problem sending Stripe confirmation email; it will be retried");
        return retryLater(note);
    }

    const reason =
        result.failure === "retry"
            ? `Gave up after ${claim.attempt} attempts. ${note}`
            : result.failure === "unknown_delivery"
              ? `Delivery outcome unknown; not retried because the server may already have the message. ${note}`
              : `Permanent failure. ${note}`;
    log.error(
        { ...context, alert: STRIPE_EMAIL_ALERT.abandoned, recipient, failure: result.failure, err: result.error },
        "Stripe confirmation email abandoned; it will not be retried automatically"
    );
    return abandon(reason);
}

// ---------------------------------------------------------------------------
// Passes, alerting and the worker
// ---------------------------------------------------------------------------

export type StripeEmailRunSummary = Record<"claimed" | "sent" | "retryScheduled" | "abandoned" | "skipped" | "lostLease" | "unrecorded", number>;

const SUMMARY_KEY: Record<StripeEmailOutcome, keyof StripeEmailRunSummary> = {
    sent: "sent",
    retry_scheduled: "retryScheduled",
    abandoned: "abandoned",
    skipped: "skipped",
    lost_lease: "lostLease",
    unrecorded: "unrecorded",
};

/** One pass: abandon emails a dead worker left with no attempts, then claim and send due ones one at a time. */
export async function runStripeEmailOutbox(
    db: StripeOutboxDb,
    log: FastifyBaseLogger,
    deps: StripeEmailOutboxDeps = {},
    options: { limit?: number; shouldStop?: () => boolean } = {}
): Promise<StripeEmailRunSummary> {
    const clock = deps.now ?? (() => new Date());
    const maxAttempts = deps.maxAttempts ?? STRIPE_EMAIL_MAX_ATTEMPTS;
    const summary: StripeEmailRunSummary = { claimed: 0, sent: 0, retryScheduled: 0, abandoned: 0, skipped: 0, lostLease: 0, unrecorded: 0 };

    const now = clock();
    const exhausted = (await guarded("recover exhausted", () =>
        db.execute(sql`
        UPDATE stripe_email_outbox
        SET status = 'abandoned', locked_until = NULL, next_attempt_at = NULL,
            last_error = 'A worker stopped while sending and no attempts were left', updated_at = ${iso(now)}
        WHERE status = 'processing' AND locked_until < ${iso(now)} AND attempts >= ${maxAttempts}
        RETURNING stripe_invoice_id
    `)
    )) as unknown as { rows: Array<Record<string, unknown>> };
    for (const row of exhausted.rows) {
        summary.abandoned += 1;
        log.error(
            { stripeInvoiceId: String(row.stripe_invoice_id), alert: STRIPE_EMAIL_ALERT.abandoned, reason: "worker_stopped_no_attempts_left" },
            "Stripe confirmation email abandoned: a worker stopped while sending and no attempts were left"
        );
    }

    while (summary.claimed < (options.limit ?? WORKER_BATCH_LIMIT) && !options.shouldStop?.()) {
        const claim = await claimNextStripeEmail(db, { now: clock(), maxAttempts });
        if (!claim) break;
        summary.claimed += 1;
        summary[SUMMARY_KEY[await processClaimedStripeEmail(db, log, claim, deps)]] += 1;
    }
    return summary;
}

/** Logs ONE error line when emails need a person: recently abandoned, long overdue, or stuck mid-send. */
export async function reportStripeEmailsNeedingAttention(db: Pick<Db, "execute">, log: FastifyBaseLogger, now: Date): Promise<number> {
    const overdueBefore = new Date(now.getTime() - OVERDUE_AFTER_MS);
    const result = (await guarded("attention report", () =>
        db.execute(sql`
        SELECT status, stripe_invoice_id FROM stripe_email_outbox
        WHERE (status = 'abandoned' AND updated_at > ${iso(new Date(now.getTime() - ABANDONED_REPORT_WINDOW_MS))}
               AND coalesce(last_error, '') NOT LIKE ${`${SKIPPED_NOTE_PREFIX}%`})
           OR (status = 'pending' AND next_attempt_at < ${iso(overdueBefore)})
           OR (status = 'processing' AND locked_until < ${iso(overdueBefore)})
        ORDER BY updated_at
        LIMIT 500
    `)
    )) as unknown as { rows: Array<Record<string, unknown>> };

    if (result.rows.length === 0) return 0;
    const count = (status: string) => result.rows.filter((row) => row.status === status).length;
    log.error(
        {
            alert: STRIPE_EMAIL_ALERT.attention,
            abandoned: count("abandoned"),
            overdue: count("pending"),
            stuck: count("processing"),
            stripeInvoiceIds: result.rows.slice(0, 10).map((row) => String(row.stripe_invoice_id)),
        },
        "Stripe confirmation emails need attention"
    );
    return result.rows.length;
}

export type StripeEmailWorker = {
    /** Runs one pass now (used by tests, and by the timer). */
    tick(): Promise<StripeEmailRunSummary | null>;
    /** Stops the timer, starts no further email, and waits (bounded) for the one being sent. */
    stop(options?: { timeoutMs?: number }): Promise<{ timedOut: boolean }>;
};

/** A first pass shortly after start-up (recovery after a restart), then one every interval. Passes never overlap. */
export function startStripeEmailOutboxWorker(options: {
    db: StripeOutboxDb;
    log: FastifyBaseLogger;
    deps?: StripeEmailOutboxDeps;
    intervalMs?: number;
    initialDelayMs?: number;
}): StripeEmailWorker {
    const clock = options.deps?.now ?? (() => new Date());
    let stopped = false;
    let timer: NodeJS.Timeout | undefined;
    let running: Promise<StripeEmailRunSummary | null> | undefined;
    let lastAlertAt = 0;

    const pass = async (): Promise<StripeEmailRunSummary | null> => {
        try {
            const summary = await runStripeEmailOutbox(options.db, options.log, options.deps, { shouldStop: () => stopped });
            if (summary.claimed > 0 || summary.abandoned > 0) options.log.info({ ...summary }, "Stripe email worker pass finished");
            const now = clock();
            if (!stopped && now.getTime() - lastAlertAt >= ALERT_INTERVAL_MS && (await reportStripeEmailsNeedingAttention(options.db, options.log, now)) > 0) {
                lastAlertAt = now.getTime();
            }
            return summary;
        } catch (error) {
            options.log.error({ err: summarizeEmailError(error) }, "Stripe email worker pass failed; it will try again");
            return null;
        }
    };

    const tick = () => (running ??= pass().finally(() => (running = undefined)));

    const schedule = (delayMs: number) => {
        if (stopped) return;
        timer = setTimeout(() => void tick().finally(() => schedule(options.intervalMs ?? STRIPE_EMAIL_WORKER_INTERVAL_MS)), delayMs);
    };
    schedule(options.initialDelayMs ?? WORKER_INITIAL_DELAY_MS);

    return {
        tick,
        async stop(stopOptions = {}) {
            stopped = true;
            if (timer) clearTimeout(timer);
            if (!running) return { timedOut: false };
            let waitTimer: NodeJS.Timeout | undefined;
            const expired = new Promise<false>((resolve) => {
                waitTimer = setTimeout(() => resolve(false), stopOptions.timeoutMs ?? STRIPE_EMAIL_SHUTDOWN_GRACE_MS);
            });
            const finished = await Promise.race([running.then(() => true as const), expired]);
            if (waitTimer) clearTimeout(waitTimer);
            return { timedOut: !finished };
        },
    };
}
