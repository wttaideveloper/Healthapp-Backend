import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from "fastify";

import { auditLogs } from "@db/schema";

/**
 * Audit recording.
 *
 * One generic writer used by every module. Call sites stay a single statement so
 * business logic is not reshaped around auditing.
 *
 * FAILURE POLICY — deliberate and important:
 * `recordAuditEvent` never throws by default. An audit insert failing must not
 * turn a successful workspace creation into a 500 for the administrator who
 * performed it. Failures are logged at `error` level so they surface in normal
 * log monitoring instead of disappearing.
 *
 * Destructive account changes (user deactivation, permanent deletes) pass
 * `throwOnFailure: true` so a failed audit write rolls back the surrounding
 * transaction instead of leaving an unlogged destructive change.
 */

/** Anything that can execute an insert: the pooled db or an open transaction. */
export type AuditExecutor = Pick<FastifyInstance["db"], "insert">;

/**
 * Every action this system records. Values are stable machine keys — the admin
 * UI derives its filter list from what actually appears in the data, so adding a
 * key here is the only step needed to surface a new action.
 *
 * Naming: "<resource>.<past-tense-verb>".
 */
export const AUDIT_ACTIONS = {
    ADMIN_LOGIN: "auth.admin_login",
    PASSWORD_RESET: "auth.password_reset",

    ADMIN_CREATED: "admin.created",
    ADMIN_PROMOTED: "admin.promoted",
    USER_DEACTIVATED: "user.deactivated",
    USER_PERMANENTLY_DELETED: "user.permanently_deleted",

    WORKSPACE_CREATED: "workspace.created",
    WORKSPACE_UPDATED: "workspace.updated",
    WORKSPACE_REVOKED: "workspace.revoked",
    WORKSPACE_PERMANENTLY_DELETED: "workspace.permanently_deleted",
    WORKSPACE_SUBSCRIPTION_CHANGED: "workspace.subscription_changed",
    WORKSPACE_PROVISIONED_SHOPIFY: "workspace.provisioned_shopify",
    WORKSPACE_LICENSES_UPDATED_SHOPIFY: "workspace.licenses_updated_shopify",
    WORKSPACE_CANCELLED_SHOPIFY: "workspace.cancelled_shopify",
    /** A paid Shopify order with Health Age products that could not be provisioned (no purchaser email) and needs a person. */
    SHOPIFY_ORDER_NEEDS_REVIEW: "shopify_order.needs_review",

    MEMBER_INVITED: "member.invited",
    MEMBER_JOINED: "member.joined",
    MEMBER_ROLE_CHANGED: "member.role_changed",
    MEMBER_RESTORED: "member.restored",
    MEMBER_REMOVED: "member.removed",
    MEMBER_PERMANENTLY_DELETED: "member.permanently_deleted",
    INVITATION_REVOKED: "invitation.revoked",

    BILLING_BACKFILL_STARTED: "billing.backfill_started",
    BILLING_BACKFILL_COMPLETED: "billing.backfill_completed",
    BILLING_EXPORT_DOWNLOADED: "billing.export_downloaded",
    BILLING_UNMATCHED_REVIEWED: "billing.unmatched_reviewed",

    /** A stored Stripe customer no longer existed for the configured key and a new one took its place. Keeps the old id. */
    STRIPE_CUSTOMER_REPLACED: "billing.stripe_customer_replaced",

    APP_UPDATE_CREATED: "app_update.created",
    APP_UPDATE_UPDATED: "app_update.updated",
    APP_UPDATE_PUBLISHED: "app_update.published",
    APP_UPDATE_WITHDRAWN: "app_update.withdrawn",
} as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[keyof typeof AUDIT_ACTIONS];

export const AUDIT_TARGETS = {
    WORKSPACE: "workspace",
    MEMBER: "member",
    USER: "user",
    SESSION: "session",
    BILLING: "billing",
    APP_UPDATE: "app_update",
} as const;

export type AuditTargetType = (typeof AUDIT_TARGETS)[keyof typeof AUDIT_TARGETS];

export type AuditActor = {
    id?: string | null;
    email?: string | null;
    role?: string | null;
};

export type AuditEventInput = {
    action: AuditAction;
    /** Omit for system actors such as provider webhooks. */
    actor?: AuditActor | null;
    target?: {
        type: AuditTargetType;
        id?: string | null;
        /** Human-readable name kept alongside the id so the row stays legible. */
        label?: string | null;
    } | null;
    workspace?: { id?: string | null; name?: string | null } | null;
    result?: "success" | "failure";
    metadata?: Record<string, unknown> | null;
    /**
     * When true, a failed insert rethrows so a surrounding transaction can
     * roll back. Default stays best-effort so unrelated admin writes are not
     * failed by the audit trail.
     */
    throwOnFailure?: boolean;
};

/** Pulls the signed-in actor off the request. Null when unauthenticated. */
export function auditActorFromRequest(req: FastifyRequest): AuditActor | null {
    const authUser = req.authUser;
    if (!authUser) return null;
    return { id: authUser.sub, email: authUser.email, role: authUser.role };
}

/** UUID columns reject arbitrary text; a malformed id must not fail the write. */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function asUuidOrNull(value: string | null | undefined): string | null {
    return typeof value === "string" && UUID_PATTERN.test(value) ? value : null;
}

/**
 * Writes one audit row.
 *
 * @param db  Pooled db, or a transaction to tie the record to the same commit.
 * By default this never throws. Pass `throwOnFailure: true` to fail the caller.
 */
export async function recordAuditEvent(
    db: AuditExecutor,
    log: FastifyBaseLogger,
    input: AuditEventInput
): Promise<void> {
    try {
        await db.insert(auditLogs).values({
            action: input.action,
            actorUserId: asUuidOrNull(input.actor?.id),
            actorEmail: input.actor?.email ?? null,
            actorRole: input.actor?.role ?? null,
            targetType: input.target?.type ?? null,
            targetId: input.target?.id ?? null,
            targetLabel: input.target?.label ?? null,
            workspaceId: asUuidOrNull(input.workspace?.id),
            workspaceName: input.workspace?.name ?? null,
            result: input.result ?? "success",
            metadata: input.metadata ?? null,
        });
    } catch (error) {
        log.error({ err: error, action: input.action }, "Failed to write audit log entry");
        if (input.throwOnFailure) throw error;
    }
}

/**
 * Field-level diff for update actions, limited to the keys that actually changed.
 *
 * Keeps metadata small and meaningful: an admin reading the drawer sees
 * `seatLimit: 20 -> 50`, not a dump of the whole record. Values are coerced to
 * primitives so nothing sensitive or unbounded can be captured by accident.
 */
export function buildAuditChangeSet<T extends Record<string, unknown>>(
    before: T,
    after: T,
    fields: ReadonlyArray<keyof T & string>
): Record<string, { from: unknown; to: unknown }> | null {
    const changes: Record<string, { from: unknown; to: unknown }> = {};

    for (const field of fields) {
        const from = normalizeAuditValue(before[field]);
        const to = normalizeAuditValue(after[field]);
        if (from !== to) changes[field] = { from, to };
    }

    return Object.keys(changes).length > 0 ? changes : null;
}

function normalizeAuditValue(value: unknown): string | number | boolean | null {
    if (value === null || value === undefined) return null;
    if (value instanceof Date) return value.toISOString();
    if (typeof value === "number" || typeof value === "boolean") return value;
    return String(value);
}
