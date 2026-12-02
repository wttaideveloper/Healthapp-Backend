import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { randomUUID } from "node:crypto";

import { createBillingHarness, type BillingHarness } from "../revenuecat/revenuecat.test-env";

const REPORTS = "/api/v1/reports";
const CHANGES = "/api/v1/report-sync/changes";
const TODAY = new Date().toISOString().slice(0, 10);

function reportCreate(id = `report-${randomUUID()}`, mutationId = randomUUID()) {
    return {
        id,
        mutationId,
        userName: "Test User",
        userEmail: null,
        title: "Test assessment",
        answers: [],
        reportData: { healthAge: 42 },
        date: TODAY,
        // A hostile client must not be able to backdate its usage receipt.
        createdAt: "2000-01-01T00:00:00.000Z",
    };
}

async function seedStripe(h: BillingHarness, userId: string, options: {
    status?: string;
    providerStatus?: string;
    expiresAt?: string;
    cancelAtPeriodEnd?: boolean;
} = {}) {
    const status = options.status ?? "active";
    const providerStatus = options.providerStatus ?? status;
    const expiresAt = options.expiresAt ?? "2099-01-01T00:00:00.000Z";
    const cancelAtPeriodEnd = options.cancelAtPeriodEnd ?? false;
    await h.database.exec(`
        INSERT INTO stripe_subscriptions
            (user_id, stripe_customer_id, stripe_subscription_id, status, provider_status,
             current_period_end, cancel_at_period_end, auto_renewing)
        VALUES
            ('${userId}', 'cus_${randomUUID()}', 'sub_${randomUUID()}', '${status}', '${providerStatus}',
             '${expiresAt}', ${cancelAtPeriodEnd}, ${!cancelAtPeriodEnd})
    `);
}

async function seedStoreEntitlement(h: BillingHarness, userId: string, options: {
    status?: string;
    isActive?: boolean;
    expiresAt?: string;
    autoRenewing?: boolean;
} = {}) {
    const status = options.status ?? "active";
    const isActive = options.isActive ?? true;
    const expiresAt = options.expiresAt ?? "2099-01-01T00:00:00.000Z";
    const autoRenewing = options.autoRenewing ?? true;
    await h.database.exec(`
        INSERT INTO store_entitlements
            (platform, store, original_transaction_id, product_id, entitlement_id, expires_at,
             is_active, owner_user_id, status, auto_renewing, last_verified_at, last_verified_source, rc_app_user_id)
        VALUES
            ('ios', 'app_store', 'original_${randomUUID()}', 'healthage_pro_annual', 'pro', '${expiresAt}',
             ${isActive}, '${userId}', '${status}', ${autoRenewing}, now(), 'revenuecat_api', '${userId}')
    `);
}

async function createReport(h: BillingHarness, user: { id: string; email: string }, body = reportCreate()) {
    return h.request("POST", REPORTS, user, body);
}

describe("report sync entitlement and free usage enforcement", () => {
    let h: BillingHarness;

    before(async () => {
        h = await createBillingHarness();
    });

    beforeEach(async () => {
        await h.reset();
    });

    after(async () => {
        await h.close();
    });

    it("requires authentication and caps free report creates across both routes using server receipts", async () => {
        const free = await h.createUser();
        const payload = reportCreate();
        const unauthenticated = await h.request("POST", REPORTS, null, payload);
        assert.equal(unauthenticated.statusCode, 401);
        assert.equal((await h.request("GET", REPORTS, null)).statusCode, 401);

        const acceptedIds: string[] = [];
        for (let index = 0; index < 3; index += 1) {
            const payloadForCreate = reportCreate();
            acceptedIds.push(payloadForCreate.id);
            const response = await createReport(h, free, payloadForCreate);
            assert.equal(response.statusCode, 201, response.body);
        }
        const freeHistory = await h.request("GET", REPORTS, free);
        assert.equal(freeHistory.statusCode, 200);
        assert.equal(freeHistory.json().items.length, 3);
        assert.equal((await h.request("GET", `${REPORTS}/${acceptedIds[0]}`, free)).statusCode, 200);
        assert.equal((await h.request("GET", CHANGES, free)).statusCode, 403);

        const fourth = reportCreate();
        const bypassAttempt = await createReport(h, free, {
            ...fourth,
            hasAccess: true,
            subscriptionStatus: "active",
            usageLimit: 999999,
        });
        assert.equal(bypassAttempt.statusCode, 403);
        assert.equal(bypassAttempt.json().error.code, "FORBIDDEN");

        const batchAttempt = reportCreate();
        const batch = await h.request("POST", "/api/v1/report-sync/mutations", free, {
            mutations: [{ ...batchAttempt, type: "report.create" }],
        });
        assert.equal(batch.statusCode, 403);

        const stored = await h.database.rows<{ total: number }>(
            `SELECT count(*)::int AS total FROM health_reports WHERE user_id = '${free.id}' AND deleted_at IS NULL`
        );
        assert.equal(stored[0]?.total, 3);

        const batchFree = await h.createUser();
        const batchCreates = await h.request("POST", "/api/v1/report-sync/mutations", batchFree, {
            mutations: Array.from({ length: 4 }, () => ({ ...reportCreate(), type: "report.create" })),
        });
        assert.equal(batchCreates.statusCode, 403);
        const rolledBack = await h.database.rows<{ total: number }>(
            `SELECT count(*)::int AS total FROM health_reports WHERE user_id = '${batchFree.id}'`
        );
        assert.equal(rolledBack[0]?.total, 0, "the over-limit batch is atomic");
    });

    it("does not charge idempotent replays against the free allowance", async () => {
        const free = await h.createUser();
        const first = reportCreate();
        const initial = await createReport(h, free, first);
        const replay = await createReport(h, free, first);
        assert.equal(initial.statusCode, 201, initial.body);
        assert.equal(replay.statusCode, 201, replay.body);
        assert.equal(replay.json().results[0].replayed, true);

        assert.equal((await createReport(h, free)).statusCode, 201);
        assert.equal((await createReport(h, free)).statusCode, 201);
        const fourth = await createReport(h, free);
        assert.equal(fourth.statusCode, 403);
    });

    it("allows active individual subscriptions to read history and create without the free cap", async () => {
        const premium = await h.createUser();
        await seedStripe(h, premium.id);

        assert.equal((await h.request("GET", REPORTS, premium)).statusCode, 200);
        assert.equal((await h.request("GET", CHANGES, premium)).statusCode, 200);
        for (let index = 0; index < 5; index += 1) {
            const response = await createReport(h, premium, reportCreate());
            assert.equal(response.statusCode, 201, response.body);
        }
        const reports = await h.request("GET", REPORTS, premium);
        assert.equal(reports.json().items.length, 5);
        const firstReportId = reports.json().items[0].id as string;
        assert.equal((await h.request("GET", `${REPORTS}/${firstReportId}`, premium)).statusCode, 200);
        const directUpdate = await h.request("PATCH", `${REPORTS}/${firstReportId}`, premium, {
            mutationId: randomUUID(),
            expectedVersion: 1,
            changes: { title: "Updated by premium account" },
        });
        assert.equal(directUpdate.statusCode, 200, directUpdate.body);
        const batchUpdate = await h.request("POST", "/api/v1/report-sync/mutations", premium, {
            mutations: [{
                type: "report.update",
                mutationId: randomUUID(),
                id: firstReportId,
                expectedVersion: 2,
                changes: { title: "Updated in sync batch" },
            }],
        });
        assert.equal(batchUpdate.statusCode, 200, batchUpdate.body);
    });

    it("denies history and unlimited creation for expired, refunded, and disputed subscriptions", async () => {
        const expired = await h.createUser();
        await seedStripe(h, expired.id, { expiresAt: "2000-01-01T00:00:00.000Z" });

        const refunded = await h.createUser();
        await seedStripe(h, refunded.id, { providerStatus: "refunded" });

        const disputed = await h.createUser();
        await seedStripe(h, disputed.id, { providerStatus: "disputed" });

        for (const user of [expired, refunded, disputed]) {
            const history = await h.request("GET", REPORTS, user);
            assert.equal(history.statusCode, 200, history.body);
            assert.equal(history.json().items.length, 0);
            assert.equal((await h.request("GET", CHANGES, user)).statusCode, 403);
            assert.equal((await createReport(h, user)).statusCode, 201);
            assert.equal((await createReport(h, user)).statusCode, 201);
            assert.equal((await createReport(h, user)).statusCode, 201);
            assert.equal((await createReport(h, user)).statusCode, 403);
            assert.equal((await h.request("GET", REPORTS, user)).json().items.length, 3);
        }
    });

    it("keeps access through a canceled-at-period-end paid-through date", async () => {
        const canceled = await h.createUser();
        await seedStripe(h, canceled.id, {
            status: "active",
            providerStatus: "active",
            expiresAt: "2099-01-01T00:00:00.000Z",
            cancelAtPeriodEnd: true,
        });

        assert.equal((await h.request("GET", REPORTS, canceled)).statusCode, 200);
        for (let index = 0; index < 4; index += 1) {
            assert.equal((await createReport(h, canceled)).statusCode, 201);
        }
    });

    it("uses RevenueCat server entitlement state for active, canceled, refunded, and revoked store purchases", async () => {
        const active = await h.createUser();
        await seedStoreEntitlement(h, active.id);
        assert.equal((await h.request("GET", REPORTS, active)).statusCode, 200);
        for (let index = 0; index < 4; index += 1) {
            assert.equal((await createReport(h, active)).statusCode, 201);
        }

        const canceled = await h.createUser();
        await seedStoreEntitlement(h, canceled.id, { status: "cancelled", autoRenewing: false });
        assert.equal((await h.request("GET", REPORTS, canceled)).statusCode, 200);

        const refunded = await h.createUser();
        await seedStoreEntitlement(h, refunded.id, { status: "refunded", isActive: false });
        assert.equal((await h.request("GET", REPORTS, refunded)).statusCode, 200);
        assert.equal((await h.request("GET", CHANGES, refunded)).statusCode, 403);

        const revoked = await h.createUser();
        await seedStoreEntitlement(h, revoked.id, { status: "revoked", isActive: false });
        assert.equal((await h.request("GET", REPORTS, revoked)).statusCode, 200);
        assert.equal((await h.request("GET", CHANGES, revoked)).statusCode, 403);

        const expired = await h.createUser();
        await seedStoreEntitlement(h, expired.id, { expiresAt: "2000-01-01T00:00:00.000Z" });
        assert.equal((await h.request("GET", REPORTS, expired)).statusCode, 200);
        assert.equal((await h.request("GET", CHANGES, expired)).statusCode, 403);
    });

    it("honors active workspace entitlement for an ordinary workspace member", async () => {
        const member = await h.createUser();
        const [workspace] = await h.database.rows<{ id: string }>(`
            INSERT INTO workspaces (name, owner_email, owner_user_id, seat_limit)
            VALUES ('Paid Workspace', '${member.email}', '${member.id}', 10)
            RETURNING id
        `);
        await h.database.exec(`
            INSERT INTO workspace_members (workspace_id, user_id, email, role, status)
            VALUES ('${workspace!.id}', '${member.id}', '${member.email}', 'member', 'active')
        `);

        assert.equal((await h.request("GET", REPORTS, member)).statusCode, 200);
        for (let index = 0; index < 4; index += 1) {
            const response = await createReport(h, member);
            assert.equal(response.statusCode, 201, response.body);
        }
    });

    it("does not carry premium access across account switching", async () => {
        const premium = await h.createUser();
        const free = await h.createUser();
        await seedStripe(h, premium.id);

        for (let index = 0; index < 4; index += 1) {
            assert.equal((await createReport(h, premium)).statusCode, 201);
        }
        assert.equal((await h.request("GET", REPORTS, premium)).statusCode, 200);
        assert.equal((await h.request("GET", REPORTS, free)).statusCode, 200);
        assert.equal((await h.request("GET", REPORTS, free)).json().items.length, 0);
        assert.equal((await h.request("GET", CHANGES, free)).statusCode, 403);

        for (let index = 0; index < 3; index += 1) {
            assert.equal((await createReport(h, free)).statusCode, 201);
        }
        assert.equal((await createReport(h, free)).statusCode, 403);
    });

    it("protects direct and batched report updates but preserves free delete and group operations", async () => {
        const free = await h.createUser();
        const created = reportCreate();
        assert.equal((await createReport(h, free, created)).statusCode, 201);

        const detail = await h.request("GET", `${REPORTS}/${created.id}`, free);
        assert.equal(detail.statusCode, 200);

        const directUpdate = await h.request("PATCH", `${REPORTS}/${created.id}`, free, {
            mutationId: randomUUID(),
            expectedVersion: 1,
            changes: { title: "Changed title" },
        });
        assert.equal(directUpdate.statusCode, 403);

        const batchUpdate = await h.request("POST", "/api/v1/report-sync/mutations", free, {
            mutations: [{
                type: "report.update",
                mutationId: randomUUID(),
                id: created.id,
                expectedVersion: 1,
                changes: { title: "Changed title" },
            }],
        });
        assert.equal(batchUpdate.statusCode, 403);

        const deletion = await h.request("DELETE", `${REPORTS}/${created.id}`, free, {
            mutationId: randomUUID(),
            expectedVersion: 1,
        });
        assert.equal(deletion.statusCode, 200, deletion.body);

        const group = await h.request("POST", "/api/v1/report-groups", free, {
            id: `group-${randomUUID()}`,
            mutationId: randomUUID(),
            name: "My group",
            description: "Free account data",
        });
        assert.equal(group.statusCode, 201, group.body);
    });

    it("does not expose older history to a free account even when the client backdates a report", async () => {
        const free = await h.createUser();
        const old = reportCreate();
        assert.equal((await createReport(h, free, old)).statusCode, 201);
        await h.database.exec(`
            UPDATE health_report_sync_mutations
            SET created_at = now() - interval '1 day'
            WHERE user_id = '${free.id}' AND mutation_id = '${old.mutationId}'
        `);

        const today = reportCreate();
        assert.equal((await createReport(h, free, today)).statusCode, 201);
        const history = await h.request("GET", REPORTS, free);
        assert.equal(history.statusCode, 200);
        assert.deepEqual(history.json().items.map((report: { id: string }) => report.id), [today.id]);
        assert.equal((await h.request("GET", `${REPORTS}/${old.id}`, free)).statusCode, 403);
        assert.equal((await h.request("GET", `${REPORTS}/${today.id}`, free)).statusCode, 200);
    });
});
