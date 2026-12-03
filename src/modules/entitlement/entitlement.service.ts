import { and, eq, isNull } from "drizzle-orm";
import { FastifyInstance } from "fastify";

import { storeEntitlements, stripeSubscriptions, users, workspaceMembers, workspaces } from "@db/schema";
import { effectiveStatus, hasStoreAccess, paidThrough } from "@modules/revenuecat/revenuecat.model";
import { isWorkspaceAccessActive } from "@modules/workspace/workspace.util";
import { AUDIT_ACTIONS, AUDIT_TARGETS, recordAuditEvent } from "@modules/audit/audit.service";
import { stripeSettingsFor, stripeStanding } from "@modules/stripe/stripe.mode";
import { ForbiddenError } from "@core/errors/http-errors";

export type EntitlementSource = "workspace" | "individual_iap" | "individual_stripe" | null;

export type EntitlementState = {
    hasAccess: boolean;
    source: EntitlementSource;
    expiresAt: string | null;
    providerStatus: string | null;
    autoRenewing: boolean | null;
    workspace: {
        id: string;
        name: string;
        role: string;
        memberStatus: string;
        plan: string;
        seatLimit: number;
        subscriptionStatus: string;
    } | null;
    individual: {
        provider: "revenuecat" | "stripe";
        productId: string | null;
        status: string | null;
        /**
         * true: the access comes from state the provider itself confirmed (webhook or server-side read).
         * false: a legacy record reported by the app before verification existed, honoured until its own end date.
         */
        verified: boolean;
    } | null;
};

/** Stripe statuses that mean "paid up". past_due / unpaid / incomplete / canceled grant nothing. */
const STRIPE_ACCESS_STATUSES = new Set(["active", "trialing"]);
/** Set on a Stripe row when its latest invoice was refunded or disputed: access ends even though the subscription lives on. */
const STRIPE_REVOKED_PROVIDER_STATUSES = new Set(["refunded", "disputed"]);

export function isStripeSubscriptionActive(
    status: string,
    expiresAt: Date | null,
    providerStatus: string | null = null,
    now: Date = new Date()
): boolean {
    if (!STRIPE_ACCESS_STATUSES.has(status)) return false;
    if (providerStatus && STRIPE_REVOKED_PROVIDER_STATUSES.has(providerStatus)) return false;
    if (!expiresAt) return true;
    return expiresAt.getTime() > now.getTime();
}

export async function linkWorkspaceMembershipsForUser(
    app: FastifyInstance,
    user: { id: string; email: string }
): Promise<void> {
    const now = new Date();

    // Workspace invites are email-first, so account creation/login claims pending seats.
    // `.returning()` captures exactly which seats were claimed by THIS call, which
    // is the real "member joined" moment — a no-op run returns nothing and audits
    // nothing. Runs on every login, so it must stay a single statement.
    const claimedSeats = await app.db
        .update(workspaceMembers)
        .set({
            userId: user.id,
            status: "active",
            joinedAt: now,
            updatedAt: now,
        })
        .where(and(eq(workspaceMembers.email, user.email), isNull(workspaceMembers.userId), eq(workspaceMembers.status, "invited")))
        .returning({
            id: workspaceMembers.id,
            workspaceId: workspaceMembers.workspaceId,
            role: workspaceMembers.role,
        });

    for (const seat of claimedSeats) {
        // The member is their own actor here: accepting an invitation is an action
        // they took, not something an administrator did to them.
        await recordAuditEvent(app.db, app.log, {
            action: AUDIT_ACTIONS.MEMBER_JOINED,
            actor: { id: user.id, email: user.email },
            target: { type: AUDIT_TARGETS.MEMBER, id: seat.id, label: user.email },
            workspace: { id: seat.workspaceId },
            metadata: { role: seat.role },
        });
    }

    await app.db
        .update(workspaces)
        .set({
            ownerUserId: user.id,
            updatedAt: now,
        })
        .where(and(eq(workspaces.ownerEmail, user.email), isNull(workspaces.ownerUserId)));
}

export type WorkspaceAccessCandidate = {
    workspaceId: string;
    workspaceName: string;
    role: string;
    memberStatus: string;
    plan: string;
    seatLimit: number;
    workspaceStatus: string;
    subscriptionStatus: string;
    expiresAt: Date | null;
    updatedAt: Date;
};

export function selectPreferredWorkspaceAccess(
    candidates: WorkspaceAccessCandidate[]
): WorkspaceAccessCandidate | null {
    const active = candidates.filter((candidate) =>
        isWorkspaceAccessActive({
            workspaceStatus: candidate.workspaceStatus,
            subscriptionStatus: candidate.subscriptionStatus,
            expiresAt: candidate.expiresAt,
        })
    );

    if (active.length === 0) {
        return null;
    }

    active.sort((left, right) => {
        const updatedDiff = right.updatedAt.getTime() - left.updatedAt.getTime();
        if (updatedDiff !== 0) {
            return updatedDiff;
        }
        return left.workspaceId.localeCompare(right.workspaceId);
    });

    return active[0] ?? null;
}

export const NO_ACCESS_ENTITLEMENT: EntitlementState = {
    hasAccess: false,
    source: null,
    expiresAt: null,
    providerStatus: null,
    autoRenewing: null,
    workspace: null,
    individual: null,
};

export type EntitlementOptions = {
    /**
     * false: ignore Stripe test grants (STRIPE_TEST_ACCESS_SUBSCRIPTION_IDS). The checkout uses it, so the API does not
     * refuse a purchase because of one. (The apps still show such a person as Pro and offer no Subscribe button.)
     * Everything else counts them.
     */
    includeTestGrants?: boolean;
};

export async function getEntitlementState(app: FastifyInstance, userId: string, options: EntitlementOptions = {}): Promise<EntitlementState> {
    const now = new Date();

    const [account] = await app.db
        .select({ status: users.status })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);

    // Deactivated accounts keep billing rows, but must not unlock the app.
    if (!account || account.status === "disabled") {
        return { ...NO_ACCESS_ENTITLEMENT };
    }

    // Workspace access wins over individual purchases so organization users never see paywalls.
    // Prefer an active workspace; a cancelled/expired row must not shadow a valid one.
    const memberships = await app.db
        .select({
            workspaceId: workspaces.id,
            workspaceName: workspaces.name,
            role: workspaceMembers.role,
            memberStatus: workspaceMembers.status,
            plan: workspaces.plan,
            seatLimit: workspaces.seatLimit,
            workspaceStatus: workspaces.status,
            subscriptionStatus: workspaces.subscriptionStatus,
            expiresAt: workspaces.expiresAt,
            updatedAt: workspaces.updatedAt,
        })
        .from(workspaceMembers)
        .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
        .where(and(eq(workspaceMembers.userId, userId), eq(workspaceMembers.status, "active")));

    const workspaceAccess = selectPreferredWorkspaceAccess(memberships);

    if (workspaceAccess) {
        return {
            hasAccess: true,
            source: "workspace",
            expiresAt: workspaceAccess.expiresAt?.toISOString() ?? null,
            providerStatus: workspaceAccess.subscriptionStatus,
            autoRenewing: null,
            workspace: {
                id: workspaceAccess.workspaceId,
                name: workspaceAccess.workspaceName,
                role: workspaceAccess.role,
                memberStatus: workspaceAccess.memberStatus,
                plan: workspaceAccess.plan,
                seatLimit: workspaceAccess.seatLimit,
                subscriptionStatus: workspaceAccess.subscriptionStatus,
            },
            individual: null,
        };
    }

    // Individual access comes from App Store / Play Store (verified through RevenueCat) or from Stripe. Every purchase the
    // account owns is considered: an old ended purchase must never hide a current one.
    const [storeRows, stripeRows] = await Promise.all([
        app.db.select().from(storeEntitlements).where(eq(storeEntitlements.ownerUserId, userId)),
        app.db.select().from(stripeSubscriptions).where(eq(stripeSubscriptions.userId, userId)),
    ]);

    const latestEnd = (date: Date | null): number => (date ? date.getTime() : Number.POSITIVE_INFINITY);

    const storeEntitlement = storeRows
        .filter((row) => hasStoreAccess(row, now))
        .sort((left, right) => latestEnd(paidThrough(right)) - latestEnd(paidThrough(left)))[0];

    if (storeEntitlement) {
        const storeStatus = effectiveStatus(storeEntitlement, now);
        return {
            hasAccess: true,
            source: "individual_iap",
            expiresAt: paidThrough(storeEntitlement)?.toISOString() ?? null,
            providerStatus: storeStatus,
            autoRenewing: storeEntitlement.autoRenewing,
            workspace: null,
            individual: {
                provider: "revenuecat",
                productId: storeEntitlement.productId,
                status: storeStatus,
                verified: storeEntitlement.lastVerifiedAt !== null,
            },
        };
    }

    // In live mode a Test-mode subscription grants nothing, unless it is listed as a test grant (see stripe.mode.ts).
    const stripeSettings = stripeSettingsFor(app);
    const stripeCandidate = stripeRows
        .filter((row) => isStripeSubscriptionActive(row.status, row.currentPeriodEnd, row.providerStatus, now))
        .map((row) => ({ row, standing: stripeStanding(stripeSettings, row) }))
        .filter(({ standing }) => standing === "normal" || (standing === "test_grant" && options.includeTestGrants !== false))
        // A real subscription is always preferred to a test grant; otherwise the one that ends last.
        .sort((left, right) =>
            left.standing === right.standing
                ? latestEnd(right.row.currentPeriodEnd) - latestEnd(left.row.currentPeriodEnd)
                : left.standing === "normal"
                  ? -1
                  : 1
        )[0];

    if (stripeCandidate) {
        const stripeSubscription = stripeCandidate.row;
        return {
            hasAccess: true,
            source: "individual_stripe",
            expiresAt: stripeSubscription.currentPeriodEnd?.toISOString() ?? null,
            providerStatus: stripeSubscription.providerStatus ?? stripeSubscription.status,
            // A test grant simply runs out: this server hears nothing more about it, so it must not claim to renew.
            autoRenewing: stripeCandidate.standing === "test_grant" ? false : stripeSubscription.autoRenewing,
            workspace: null,
            individual: {
                provider: "stripe",
                productId: stripeSubscription.priceId,
                status: stripeSubscription.status,
                verified: true,
            },
        };
    }

    return { ...NO_ACCESS_ENTITLEMENT };
}

/**
 * Require current server-verified premium access for a protected operation.
 * Identity must come from the authenticated request, never from its body.
 */
export async function requirePremiumEntitlement(app: FastifyInstance, userId: string): Promise<EntitlementState> {
    const entitlement = await getEntitlementState(app, userId);
    if (!entitlement.hasAccess) {
        throw new ForbiddenError("Premium access is required for this operation");
    }
    return entitlement;
}
