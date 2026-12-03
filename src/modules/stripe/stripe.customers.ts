import { eq, sql } from "drizzle-orm";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import type Stripe from "stripe";

import { NotFoundError, ServiceUnavailableError } from "@core/errors/http-errors";
import { stripeCustomers, stripeSubscriptions, users } from "@db/schema";
import { AUDIT_ACTIONS, AUDIT_TARGETS, recordAuditEvent, type AuditActor } from "@modules/audit/audit.service";

import { subscriptionLivemode, type StripeMode } from "./stripe.mode";

/**
 * The Stripe customer of an account, for the currently configured Stripe key.
 *
 * The stored binding can stop being usable: after switching from a Test key to a Live key (or to another Stripe account) the
 * stored id does not exist there. Such a binding is replaced, on the account's next checkout or billing-portal visit:
 *
 *  - only when Stripe itself says the customer does not exist (`resource_missing`) or was deleted. Any other failure
 *    (outage, bad key, rate limit) changes nothing;
 *  - never when the old customer still carries a live subscription (or one that cannot be told apart from live) that has not
 *    ended: that points at a wrong key or account, and replacing the binding would cut a paying person off from renewals;
 *  - one at a time per account (a database advisory lock), so simultaneous requests share one new customer;
 *  - keeping the old id in the audit log, in the same transaction. Subscription rows are never touched.
 */

/** A Stripe call made while a database lock is held must not wait for Stripe's long default timeout. */
const LOCKED_CALL_TIMEOUT_MS = 10_000;

/** Subscription statuses that are over for good. Everything else may still bill or grant. */
const ENDED_STATUSES = new Set(["canceled", "incomplete_expired"]);

type Db = FastifyInstance["db"];
type Executor = Pick<Db, "select">;

export const isMissingResource = (error: unknown): boolean =>
    typeof error === "object" && error !== null && (error as { code?: unknown }).code === "resource_missing";

export type CustomerCheck = "usable" | "missing" | "deleted";

export async function inspectStripeCustomer(stripe: Stripe, customerId: string): Promise<CustomerCheck> {
    try {
        const customer = await stripe.customers.retrieve(customerId);
        return (customer as { deleted?: boolean }).deleted ? "deleted" : "usable";
    } catch (error) {
        if (isMissingResource(error)) return "missing";
        throw error;
    }
}

/**
 * Of the subscriptions recorded under a customer, those that forbid replacing it: not ended, and not known to be a Test-mode
 * subscription. (A Test-mode subscription never forbids it: nothing was paid.)
 */
export function subscriptionsBlockingReplacement<T extends { status: string; payloadJson: unknown }>(rows: T[]): T[] {
    return rows.filter((row) => !ENDED_STATUSES.has(row.status) && subscriptionLivemode(row.payloadJson) !== false);
}

async function storedCustomerId(db: Executor, userId: string): Promise<string | null> {
    const [row] = await db
        .select({ stripeCustomerId: stripeCustomers.stripeCustomerId })
        .from(stripeCustomers)
        .where(eq(stripeCustomers.userId, userId))
        .limit(1);
    return row?.stripeCustomerId ?? null;
}

export type EnsureCustomerContext = {
    db: Db;
    stripe: Stripe;
    log: FastifyBaseLogger;
    actor: AuditActor | null;
    mode: StripeMode;
};

export async function ensureStripeCustomer(ctx: EnsureCustomerContext, userId: string): Promise<string> {
    const { db, stripe, log } = ctx;
    const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (!user) {
        throw new NotFoundError("User not found");
    }

    const stored = await storedCustomerId(db, userId);
    let unusable: { id: string; reason: Exclude<CustomerCheck, "usable"> } | null = null;
    if (stored) {
        const check = await inspectStripeCustomer(stripe, stored);
        if (check === "usable") return stored;
        unusable = { id: stored, reason: check };
    }

    return db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`stripe-customer:${userId}`}, 0))`);

        const [row] = await tx.select().from(stripeCustomers).where(eq(stripeCustomers.userId, userId)).for("update");
        // Another request created or replaced the binding while this one waited for the lock: use theirs.
        if (row && row.stripeCustomerId !== unusable?.id) return row.stripeCustomerId;

        if (row) {
            const recorded = await tx.select().from(stripeSubscriptions).where(eq(stripeSubscriptions.userId, userId));
            const blocking = subscriptionsBlockingReplacement(recorded.filter((entry) => entry.stripeCustomerId === row.stripeCustomerId));
            if (blocking.length > 0) {
                log.error(
                    { userId, stripeCustomerId: row.stripeCustomerId, subscriptions: blocking.map((entry) => entry.stripeSubscriptionId), reason: unusable?.reason },
                    "Stripe says a customer with a live subscription does not exist; NOT replacing it. Check STRIPE_SECRET_KEY belongs to the right account"
                );
                throw new ServiceUnavailableError("STRIPE_CUSTOMER_NEEDS_REVIEW", "Billing is temporarily unavailable for this account. Please contact support.");
            }
        }

        const created = await stripe.customers.create(
            {
                email: user.email,
                name: user.name,
                metadata: { userId: user.id, provider: "stripe" },
            },
            {
                // A retry after a crash gets the same customer back from Stripe instead of a second one. A replacement has
                // its own key, so it can never be answered with the customer being replaced.
                idempotencyKey: row ? `healthage-customer-${user.id}-replaces-${row.stripeCustomerId}` : `healthage-customer-${user.id}`,
                timeout: LOCKED_CALL_TIMEOUT_MS,
            }
        );

        if (row) {
            await tx.update(stripeCustomers).set({ stripeCustomerId: created.id, updatedAt: new Date() }).where(eq(stripeCustomers.id, row.id));
            await recordAuditEvent(tx, log, {
                action: AUDIT_ACTIONS.STRIPE_CUSTOMER_REPLACED,
                actor: ctx.actor,
                target: { type: AUDIT_TARGETS.USER, id: user.id, label: user.email },
                metadata: { previousCustomerId: row.stripeCustomerId, newCustomerId: created.id, reason: unusable?.reason ?? "missing", stripeMode: ctx.mode },
                throwOnFailure: true,
            });
            return created.id;
        }

        await tx.insert(stripeCustomers).values({ userId: user.id, stripeCustomerId: created.id }).onConflictDoNothing();
        // Whoever won, the stored binding is the one used.
        return (await storedCustomerId(tx, user.id)) ?? created.id;
    });
}
