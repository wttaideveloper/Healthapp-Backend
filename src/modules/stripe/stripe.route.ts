import { eq, isNull, lte, or, sql } from "drizzle-orm";
import { FastifyInstance, FastifyRequest } from "fastify";
import Stripe from "stripe";
import z from "zod";
import { FastifyPluginAsyncZod } from "fastify-type-provider-zod";

import { env } from "@config/env";
import { BadRequestError, ConflictError, ServiceUnavailableError } from "@core/errors/http-errors";
import { billingEvents, stripeCustomers, stripeSubscriptions, users } from "@db/schema";
import { getEntitlementState } from "@modules/entitlement/entitlement.service";
import { auditActorFromRequest } from "@modules/audit/audit.service";
import { stripeInvoiceTransaction, stripeRefundTransaction } from "@modules/billing-admin/billing.drafts";
import { recordTransaction } from "@modules/billing-admin/billing.transactions";
import {
    displayPriceToMinor,
    readPricingSettings,
    resolveSubscriptionPricing,
    toPublicPricing,
    type SubscriptionPricing,
} from "@modules/pricing/pricing.config";
import { findStripePriceProblems } from "@modules/pricing/pricing.stripe";
import { ensureStripeCustomer } from "@modules/stripe/stripe.customers";
import { queueStripeConfirmationEmailSafely } from "@modules/stripe/stripe.email-outbox";
import { eventBelongsToMode, stripeSettingsFor, type StripeSettings } from "@modules/stripe/stripe.mode";

const stripeCheckoutBodySchema = z.object({
    /**
     * Never chooses the price. The server selects the Stripe Price (see src/modules/pricing); a value here is only
     * accepted when it is that same Price, and refused otherwise.
     */
    priceId: z.string().trim().min(1).max(255).optional(),
    /**
     * The price (in dollars) the person was shown. It never sets what is charged: it is only compared with the price the
     * server is currently charging, so a price that changed after the screen was drawn is reported (409 PRICE_CHANGED)
     * instead of being charged unseen. Optional, so existing clients keep working.
     */
    expectedDisplayPrice: z.number().finite().positive().max(1_000_000).optional(),
    successUrl: z.string().url().optional(),
    cancelUrl: z.string().url().optional(),
});

const stripePortalBodySchema = z.object({
    returnUrl: z.string().url().optional(),
});

/** Statuses that mean the customer is still being billed normally and will renew unless cancelled. */
const RENEWING_STRIPE_STATUSES = new Set(["active", "trialing", "past_due"]);

export type StripeRouteOptions = {
    /** Tests inject a Stripe client; production builds one from STRIPE_SECRET_KEY. */
    createStripe?: () => Stripe;
    /** Defaults to STRIPE_WEBHOOK_SECRET. */
    webhookSecret?: string | undefined;
    /** Tests pass their own pricing; the server resolves it from the environment, exactly as the pricing endpoint does. */
    pricing?: SubscriptionPricing;
};

function createDefaultStripeClient(): Stripe {
    if (!env.STRIPE_SECRET_KEY) {
        throw new BadRequestError("Stripe is not configured: missing STRIPE_SECRET_KEY");
    }

    return new Stripe(env.STRIPE_SECRET_KEY);
}

function resolveCheckoutUrls(inputSuccessUrl?: string, inputCancelUrl?: string): {
    successUrl: string;
    cancelUrl: string;
} {
    const successUrl = inputSuccessUrl ?? env.STRIPE_SUCCESS_URL;
    const cancelUrl = inputCancelUrl ?? env.STRIPE_CANCEL_URL;

    if (!successUrl || !cancelUrl) {
        throw new BadRequestError(
            "Missing checkout redirect URLs. Provide successUrl/cancelUrl in request body or set STRIPE_SUCCESS_URL and STRIPE_CANCEL_URL"
        );
    }

    return { successUrl, cancelUrl };
}

function resolvePortalReturnUrl(inputReturnUrl?: string): string {
    const returnUrl = inputReturnUrl ?? env.STRIPE_BILLING_PORTAL_RETURN_URL;
    if (!returnUrl) {
        throw new BadRequestError(
            "Missing portal return URL. Provide returnUrl in request body or set STRIPE_BILLING_PORTAL_RETURN_URL"
        );
    }

    return returnUrl;
}

/*
 * The customer <-> account binding is made server-side, for the AUTHENTICATED user (stripe.customers.ts, which also
 * replaces a binding that no longer exists for the configured key). A webhook never changes it (see resolveStripeAccount).
 * One customer per account, one account per customer: both are unique.
 */

/** A server whose key does not fit its mode takes no billing action at all, rather than acting in the wrong Stripe mode. */
function assertStripeUsable(settings: StripeSettings): void {
    if (settings.keyProblem) {
        throw new ServiceUnavailableError("STRIPE_MISCONFIGURED", "Billing is temporarily unavailable. Please try again later.");
    }
}

/**
 * Stripe's own error text names ids, modes and sometimes part of a key. It goes to the server log; the person is told only
 * that billing is unavailable.
 */
async function withoutProviderDetails<T>(req: FastifyRequest, action: () => Promise<T>): Promise<T> {
    try {
        return await action();
    } catch (error) {
        if (error instanceof Stripe.errors.StripeError) {
            req.log.error({ stripe: { type: error.type, code: error.code, message: error.message } }, "Stripe request failed");
            throw new ServiceUnavailableError("BILLING_PROVIDER_ERROR", "Billing is temporarily unavailable. Please try again later.");
        }
        throw error;
    }
}

/* ------------------------------------------------------------------------------------------------------------- */
/* Webhook                                                                                                        */
/* ------------------------------------------------------------------------------------------------------------- */

const idOf = (value: string | { id: string } | null | undefined): string | null =>
    typeof value === "string" ? value : (value?.id ?? null);

type RevokeReason = "refunded" | "disputed";

/** What a webhook event means for a subscription, worked out BEFORE the database transaction opens (it calls Stripe). */
type StripePlan =
    | { kind: "ignore"; detail: string }
    | {
          kind: "subscription";
          subscription: Stripe.Subscription;
          /** When this state was read from Stripe. Orders it against other reads of the same subscription. */
          verifiedAt: Date;
          revoke: { reason: RevokeReason; invoiceId: string } | null;
          /** Identity hints from the event, checked against the stored binding, never trusted on their own. */
          hintedUserId: string | null;
          /** The paid invoice this event reports, for the admin transaction history. */
          invoice?: unknown;
          /** The refunded charge this event reports (full or partial), with the invoice and subscription it belongs to. */
          refundCharge?: { charge: unknown; invoiceId: string | null; subscriptionId: string | null } | null;
          /** When Stripe says the event happened. */
          eventAt?: Date;
      };

async function readSubscription(stripe: Stripe, subscriptionId: string): Promise<{ subscription: Stripe.Subscription; verifiedAt: Date }> {
    // A fresh read, not the (possibly older) copy inside the event: this is what makes out-of-order delivery harmless.
    const subscription = await stripe.subscriptions.retrieve(subscriptionId);
    return { subscription, verifiedAt: new Date() };
}

async function subscriptionForCharge(
    stripe: Stripe,
    charge: Stripe.Charge
): Promise<{ subscriptionId: string; invoiceId: string } | null> {
    const paymentIntentId = idOf(charge.payment_intent);
    if (!paymentIntentId) return null;

    const payments = await stripe.invoicePayments.list({
        payment: { type: "payment_intent", payment_intent: paymentIntentId },
        limit: 1,
    });
    const invoiceId = idOf(payments.data[0]?.invoice as string | { id: string } | undefined);
    if (!invoiceId) return null;

    const invoice = await stripe.invoices.retrieve(invoiceId);
    const subscriptionId = idOf(invoice.parent?.subscription_details?.subscription as string | { id: string } | undefined);
    return subscriptionId ? { subscriptionId, invoiceId } : null;
}

async function planStripeEvent(stripe: Stripe, event: Stripe.Event): Promise<StripePlan> {
    switch (event.type) {
        case "checkout.session.completed": {
            const session = event.data.object as Stripe.Checkout.Session;
            const subscriptionId = idOf(session.subscription as string | { id: string } | null);
            // The session only announces that checkout ended. Access follows the SUBSCRIPTION's own status (an unpaid or
            // not-yet-paid checkout leaves it incomplete, which grants nothing), read from Stripe just now.
            if (session.mode !== "subscription" || !subscriptionId) return { kind: "ignore", detail: "not_a_subscription_checkout" };
            const { subscription, verifiedAt } = await readSubscription(stripe, subscriptionId);
            return {
                kind: "subscription",
                subscription,
                verifiedAt,
                revoke: null,
                hintedUserId: session.client_reference_id ?? session.metadata?.userId ?? null,
            };
        }

        case "customer.subscription.created":
        case "customer.subscription.updated": {
            const object = event.data.object as Stripe.Subscription;
            const { subscription, verifiedAt } = await readSubscription(stripe, object.id);
            return { kind: "subscription", subscription, verifiedAt, revoke: null, hintedUserId: subscription.metadata?.userId ?? null };
        }

        case "customer.subscription.deleted": {
            // A deleted subscription never comes back; the event itself says everything there is to say.
            const subscription = event.data.object as Stripe.Subscription;
            return {
                kind: "subscription",
                subscription,
                verifiedAt: new Date(event.created * 1000),
                revoke: null,
                hintedUserId: subscription.metadata?.userId ?? null,
            };
        }

        case "invoice.paid":
        case "invoice.payment_failed": {
            const invoice = event.data.object as Stripe.Invoice;
            const subscriptionId = idOf(invoice.parent?.subscription_details?.subscription as string | { id: string } | undefined);
            if (!subscriptionId) return { kind: "ignore", detail: "invoice_without_subscription" };
            const { subscription, verifiedAt } = await readSubscription(stripe, subscriptionId);
            return {
                kind: "subscription",
                subscription,
                verifiedAt,
                revoke: null,
                hintedUserId: subscription.metadata?.userId ?? null,
                // A paid invoice is a payment; a failed one moved no money.
                ...(event.type === "invoice.paid" ? { invoice, eventAt: new Date(event.created * 1000) } : {}),
            };
        }

        case "charge.refunded":
        case "charge.dispute.created": {
            let charge: Stripe.Charge;
            let reason: RevokeReason;
            let partialRefund = false;
            if (event.type === "charge.refunded") {
                charge = event.data.object as Stripe.Charge;
                // A partial refund is recorded as a refund, but it does not end access: it is not the end of the subscription.
                partialRefund = !charge.refunded;
                reason = "refunded";
            } else {
                const dispute = event.data.object as Stripe.Dispute;
                charge = typeof dispute.charge === "string" ? await stripe.charges.retrieve(dispute.charge) : dispute.charge;
                reason = "disputed";
            }

            const target = await subscriptionForCharge(stripe, charge);
            if (!target) return { kind: "ignore", detail: "charge_not_for_a_subscription" };
            const { subscription, verifiedAt } = await readSubscription(stripe, target.subscriptionId);
            return {
                kind: "subscription",
                subscription,
                verifiedAt,
                revoke: partialRefund ? null : { reason, invoiceId: target.invoiceId },
                hintedUserId: subscription.metadata?.userId ?? null,
                refundCharge:
                    event.type === "charge.refunded"
                        ? { charge, invoiceId: target.invoiceId, subscriptionId: target.subscriptionId }
                        : null,
                eventAt: new Date(event.created * 1000),
            };
        }

        default:
            return { kind: "ignore", detail: "unhandled_type" };
    }
}

type Tx = Parameters<Parameters<FastifyInstance["db"]["transaction"]>[0]>[0];

/**
 * Which account a Stripe customer belongs to: ONLY the binding created at checkout (stripe_customers). Metadata on the
 * event is a hint that must agree with it. A subscription or customer is never moved to another account here.
 */
async function resolveStripeAccount(
    tx: Tx,
    stripeCustomerId: string,
    hintedUserId: string | null
): Promise<{ userId: string } | { conflict: string } | null> {
    const [bound] = await tx
        .select({ userId: stripeCustomers.userId })
        .from(stripeCustomers)
        .where(eq(stripeCustomers.stripeCustomerId, stripeCustomerId))
        .limit(1);

    if (bound) {
        if (hintedUserId && hintedUserId !== bound.userId) return { conflict: "customer_bound_to_a_different_account" };
        return { userId: bound.userId };
    }

    // No binding yet (should not happen: checkout creates it). Accept the hint only when it names a real account that
    // does not already have a different Stripe customer.
    if (!hintedUserId) return null;
    const [account] = await tx.select({ id: users.id }).from(users).where(eq(users.id, hintedUserId)).limit(1);
    if (!account) return null;
    const [existing] = await tx
        .select({ stripeCustomerId: stripeCustomers.stripeCustomerId })
        .from(stripeCustomers)
        .where(eq(stripeCustomers.userId, hintedUserId))
        .limit(1);
    if (existing) return { conflict: "account_has_a_different_customer" };

    await tx.insert(stripeCustomers).values({ userId: hintedUserId, stripeCustomerId }).onConflictDoNothing();
    return { userId: hintedUserId };
}

function subscriptionValues(subscription: Stripe.Subscription) {
    const stripeCustomerId = idOf(subscription.customer as string | { id: string } | null);
    const firstItem = subscription.items?.data?.[0];
    const itemPeriodEnds = (subscription.items?.data ?? [])
        .map((item) => item.current_period_end)
        .filter((value): value is number => typeof value === "number");

    return {
        stripeCustomerId,
        priceId: firstItem?.price?.id ?? null,
        quantity: firstItem?.quantity ?? null,
        status: subscription.status,
        currentPeriodEnd: itemPeriodEnds.length > 0 ? new Date(Math.max(...itemPeriodEnds) * 1000) : null,
        cancelAtPeriodEnd: Boolean(subscription.cancel_at_period_end),
        // Still billed normally AND not set to end: "will renew". (It used to be "anything but canceled".)
        autoRenewing: RENEWING_STRIPE_STATUSES.has(subscription.status) && !subscription.cancel_at_period_end,
        latestInvoiceId: idOf(subscription.latest_invoice as string | { id: string } | null),
    };
}

type WebhookOutcome = { result: "processed" | "duplicate" | "ignored" | "stale" | "conflict"; detail: string | null };

async function applyStripePlan(
    app: FastifyInstance,
    event: Stripe.Event,
    plan: StripePlan
): Promise<WebhookOutcome> {
    return app.db.transaction(async (tx) => {
        // Same transaction as the state change: committed together or not at all, so a failure is retried by Stripe.
        const [recorded] = await tx
            .insert(billingEvents)
            .values({
                provider: "stripe",
                eventId: event.id,
                eventType: event.type,
                payloadJson: event as unknown as Record<string, unknown>,
            })
            .onConflictDoNothing()
            .returning({ id: billingEvents.id });
        if (!recorded) return { result: "duplicate", detail: null } satisfies WebhookOutcome;

        const finish = async (result: WebhookOutcome["result"], detail: string | null, userId: string | null = null) => {
            await tx.update(billingEvents).set({ status: result, detail, userId }).where(eq(billingEvents.id, recorded.id));
            return { result, detail } satisfies WebhookOutcome;
        };

        if (plan.kind === "ignore") return finish("ignored", plan.detail);

        // The money this event reports goes on the transaction history whatever else happens to the subscription: a payment
        // or a refund really happened even when the subscription row is unchanged, stale or in conflict.
        const record = async (userId: string | null) => {
            const observedAt = plan.eventAt ?? plan.verifiedAt;
            const draft = plan.invoice
                ? stripeInvoiceTransaction(plan.invoice, { userId, observedAt })
                : plan.refundCharge
                  ? stripeRefundTransaction(plan.refundCharge.charge, {
                        userId,
                        observedAt,
                        invoiceId: plan.refundCharge.invoiceId,
                        subscriptionId: plan.refundCharge.subscriptionId,
                    })
                  : null;
            if (draft) await recordTransaction(tx, draft);
        };

        const values = subscriptionValues(plan.subscription);
        // A paid invoice owes its customer a confirmation. It is queued with this transaction, after the state is written,
        // and cannot fail it (see stripe.email-outbox.ts). Only `invoice.paid` carries an invoice.
        const queueEmail = async (userId: string) => {
            if (!plan.invoice) return;
            await queueStripeConfirmationEmailSafely(tx, app.log, {
                userId,
                invoice: plan.invoice,
                subscription: plan.subscription,
                currentPeriodEnd: values.currentPeriodEnd,
            });
        };
        if (!values.stripeCustomerId) {
            await record(null);
            return finish("ignored", "subscription_without_customer");
        }

        // One subscription is handled by one transaction at a time.
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`stripe:${plan.subscription.id}`}, 0))`);

        const account = await resolveStripeAccount(tx, values.stripeCustomerId, plan.hintedUserId);
        if (!account) {
            await record(null);
            return finish("ignored", "no_account_for_customer");
        }
        if ("conflict" in account) {
            app.log.warn({ eventId: event.id, eventType: event.type }, "Stripe event conflicts with the stored account binding");
            await record(null);
            return finish("conflict", account.conflict);
        }

        const [existing] = await tx
            .select()
            .from(stripeSubscriptions)
            .where(eq(stripeSubscriptions.stripeSubscriptionId, plan.subscription.id))
            .for("update");

        // A subscription never changes hands.
        if (existing && existing.userId !== account.userId) {
            app.log.warn({ eventId: event.id, eventType: event.type }, "Stripe subscription belongs to a different account");
            await record(null);
            return finish("conflict", "subscription_belongs_to_a_different_account", existing.userId);
        }
        if (existing?.lastVerifiedAt && plan.verifiedAt.getTime() < existing.lastVerifiedAt.getTime()) {
            await record(account.userId);
            // The stored state is newer, but this payment is still real and is still confirmed.
            await queueEmail(account.userId);
            return finish("stale", "older_than_stored_state", account.userId);
        }

        // A refund or dispute ends access for that payment's period even though the subscription itself lives on. It
        // stays in force until Stripe reports a NEWER invoice (the next successful renewal), not a mere re-read.
        const previousRevoked =
            existing && ["refunded", "disputed"].includes(existing.providerStatus) && existing.latestInvoiceId === values.latestInvoiceId
                ? existing.providerStatus
                : null;
        const providerStatus = plan.revoke && plan.revoke.invoiceId === values.latestInvoiceId
            ? plan.revoke.reason
            : (previousRevoked ?? values.status);

        const now = new Date();
        const row = {
            userId: account.userId,
            stripeCustomerId: values.stripeCustomerId,
            stripeSubscriptionId: plan.subscription.id,
            priceId: values.priceId,
            status: values.status,
            currentPeriodEnd: values.currentPeriodEnd,
            cancelAtPeriodEnd: values.cancelAtPeriodEnd,
            providerStatus,
            autoRenewing: values.autoRenewing && !["refunded", "disputed"].includes(providerStatus),
            latestInvoiceId: values.latestInvoiceId,
            quantity: values.quantity,
            payloadJson: plan.subscription as unknown as Record<string, unknown>,
            lastVerifiedAt: plan.verifiedAt,
        };

        await tx
            .insert(stripeSubscriptions)
            .values(row)
            .onConflictDoUpdate({
                target: stripeSubscriptions.stripeSubscriptionId,
                // userId and the customer are deliberately NOT updated: they are fixed when the row is created.
                set: {
                    priceId: row.priceId,
                    status: row.status,
                    currentPeriodEnd: row.currentPeriodEnd,
                    cancelAtPeriodEnd: row.cancelAtPeriodEnd,
                    providerStatus: row.providerStatus,
                    autoRenewing: row.autoRenewing,
                    latestInvoiceId: row.latestInvoiceId,
                    quantity: row.quantity,
                    payloadJson: row.payloadJson,
                    lastVerifiedAt: row.lastVerifiedAt,
                    updatedAt: now,
                },
                setWhere: or(isNull(stripeSubscriptions.lastVerifiedAt), lte(stripeSubscriptions.lastVerifiedAt, plan.verifiedAt)),
            });

        await record(account.userId);
        await queueEmail(account.userId);
        return finish("processed", plan.revoke ? plan.revoke.reason : null, account.userId);
    });
}

export const stripeRoutes: FastifyPluginAsyncZod<StripeRouteOptions> = async (app, options) => {
    const createStripe = options.createStripe ?? createDefaultStripeClient;
    const webhookSecret = "webhookSecret" in options ? options.webhookSecret : env.STRIPE_WEBHOOK_SECRET;
    const settings = stripeSettingsFor(app);
    // Said once at start-up: which mode this server bills in, and anything wrong with its settings (never a value).
    app.log.info({ stripeMode: settings.mode, testAccessGrants: settings.testAccessSubscriptionIds.size }, "Stripe mode");
    if (settings.problems.length > 0) {
        app.log.error({ problems: settings.problems }, "Stripe configuration problem");
    }
    // The same resolution the public pricing endpoint serves, so what is displayed is what is selected here.
    const pricing = options.pricing ?? resolveSubscriptionPricing(readPricingSettings());

    app.post(
        "/checkout",
        {
            preHandler: app.authenticate,
            config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
            schema: {
                summary: "Create Stripe Checkout session",
                body: stripeCheckoutBodySchema,
                response: {
                    200: z.object({
                        ok: z.literal(true),
                        url: z.string().url(),
                    }),
                },
            },
        },
        async (req) => withoutProviderDetails(req, async () => {
            assertStripeUsable(settings);
            const stripe = createStripe();

            // Identity comes from the access token only. A guest cannot reach this handler (app.authenticate).
            const userId = req.authUser!.sub;

            // Never charge someone who already has an individual subscription: that is how people end up paying twice.
            // A test grant is not a purchase, so it does not stand in the way of buying one.
            const current = await getEntitlementState(app, userId, { includeTestGrants: false });
            if (current.hasAccess && current.source !== "workspace") {
                throw new ConflictError("You already have an active subscription.", { code: "ALREADY_SUBSCRIBED" });
            }

            // The price is selected here, on the server (regular or temporary, per the pricing configuration). Nothing the
            // client sends chooses it, and nothing is created at Stripe until it has been settled.
            const priceId = pricing.active.stripePriceId;
            if (!priceId) {
                throw new BadRequestError("Missing Stripe price id. Set STRIPE_PRICE_ID_ANNUAL");
            }
            if (req.body.priceId !== undefined && req.body.priceId !== priceId) {
                throw new BadRequestError("Unknown price");
            }
            // The person saw one price; the server is charging another (the configuration changed meanwhile). Say so
            // instead of charging it: the app shows the new price and asks again.
            if (
                req.body.expectedDisplayPrice !== undefined &&
                displayPriceToMinor(req.body.expectedDisplayPrice) !== pricing.active.amountMinor
            ) {
                throw new ConflictError("The subscription price has changed.", {
                    code: "PRICE_CHANGED",
                    pricing: toPublicPricing(pricing),
                });
            }
            // The displayed price and the charged price come from different places (this configuration and the Stripe Price).
            // A Price that charges something else than what is displayed is not used.
            const priceProblems = await findStripePriceProblems(stripe, priceId, pricing.active.amountMinor);
            if (priceProblems.length > 0) {
                req.log.error({ priceId, problems: priceProblems }, "Stripe Price does not match the pricing configuration; checkout refused");
                throw new ServiceUnavailableError("PRICING_MISCONFIGURED", "Checkout is temporarily unavailable. Please try again later.");
            }

            const { successUrl, cancelUrl } = resolveCheckoutUrls(req.body.successUrl, req.body.cancelUrl);
            const stripeCustomerId = await ensureStripeCustomer(
                { db: app.db, stripe, log: req.log, actor: auditActorFromRequest(req), mode: settings.mode },
                userId
            );

            const session = await stripe.checkout.sessions.create({
                mode: "subscription",
                customer: stripeCustomerId,
                client_reference_id: userId,
                line_items: [{ price: priceId, quantity: 1 }],
                success_url: successUrl,
                cancel_url: cancelUrl,
                metadata: {
                    userId,
                    source: "web",
                    provider: "stripe",
                },
                subscription_data: {
                    metadata: {
                        userId,
                        source: "web",
                        provider: "stripe",
                    },
                },
            });

            if (!session.url) {
                throw new BadRequestError("Stripe did not return a checkout URL");
            }

            return {
                ok: true as const,
                url: session.url,
            };
        })
    );

    app.post(
        "/portal",
        {
            preHandler: app.authenticate,
            config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
            schema: {
                summary: "Create Stripe Billing Portal session",
                body: stripePortalBodySchema,
                response: {
                    200: z.object({
                        ok: z.literal(true),
                        url: z.string().url(),
                    }),
                },
            },
        },
        async (req) => withoutProviderDetails(req, async () => {
            assertStripeUsable(settings);
            const stripe = createStripe();

            const userId = req.authUser!.sub;
            const returnUrl = resolvePortalReturnUrl(req.body.returnUrl);
            const stripeCustomerId = await ensureStripeCustomer(
                { db: app.db, stripe, log: req.log, actor: auditActorFromRequest(req), mode: settings.mode },
                userId
            );

            const session = await stripe.billingPortal.sessions.create({
                customer: stripeCustomerId,
                return_url: returnUrl,
            });

            return {
                ok: true as const,
                url: session.url,
            };
        })
    );

    app.post(
        "/webhook",
        {
            config: {
                rawBody: true,
            },
            schema: {
                summary: "Stripe webhook receiver",
                response: {
                    200: z.object({
                        ok: z.literal(true),
                    }),
                },
            },
        },
        async (req) => {
            if (!webhookSecret) {
                throw new BadRequestError("Stripe is not configured: missing STRIPE_WEBHOOK_SECRET");
            }
            // A 503 makes Stripe deliver again later, so nothing is lost while the configuration is wrong.
            assertStripeUsable(settings);

            const stripe = createStripe();
            const signature = req.headers["stripe-signature"];
            if (!signature || typeof signature !== "string") {
                throw new BadRequestError("Missing stripe-signature header");
            }

            const rawBody = (req as unknown as { rawBody?: Buffer }).rawBody;
            if (!rawBody) {
                throw new BadRequestError("Missing raw webhook body");
            }

            let event: Stripe.Event;
            try {
                event = stripe.webhooks.constructEvent(rawBody, signature, webhookSecret);
            } catch (error) {
                req.log.warn({ err: error }, "Invalid Stripe webhook signature");
                throw new BadRequestError("Invalid Stripe webhook signature");
            }

            // Anything that needs Stripe is fetched first, outside the transaction. If Stripe is unreachable this throws,
            // the answer is a 5xx and Stripe retries; nothing has been recorded as handled.
            // An event from the other Stripe mode is recorded as ignored and changes nothing.
            const plan: StripePlan = eventBelongsToMode(settings.mode, event.livemode)
                ? await planStripeEvent(stripe, event)
                : { kind: "ignore", detail: "other_stripe_mode" };
            const outcome = await applyStripePlan(app, event, plan);

            req.log.info(
                { eventId: event.id, eventType: event.type, result: outcome.result, detail: outcome.detail },
                "Stripe webhook handled"
            );

            return {
                ok: true as const,
            };
        }
    );
};
