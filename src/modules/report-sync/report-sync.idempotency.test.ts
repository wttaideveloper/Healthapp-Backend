import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { randomUUID } from "node:crypto";

import { createBillingHarness, type BillingHarness } from "../revenuecat/revenuecat.test-env";

const REPORTS = "/api/v1/reports";
const MUTATIONS = "/api/v1/report-sync/mutations";
const TODAY = new Date().toISOString().slice(0, 10);

/**
 * A create the way the app sends one for an assessment: the id is the client's identity of that assessment
 * (derived from its session), the mutationId is new for every request the client queues.
 */
function create(id: string, overrides: Record<string, unknown> = {}) {
    return {
        id,
        mutationId: randomUUID(),
        userName: "Dana",
        userEmail: null,
        title: "Report",
        answers: [{ questionId: 1, text: "Sometimes", points: 2 }],
        reportData: { name: "Dana", age: "52", healthAge: 47 },
        date: TODAY,
        createdAt: new Date().toISOString(),
        ...overrides,
    };
}

describe("one assessment is one report: a repeated create does not make a second report", () => {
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

    const countReports = async (userId: string) =>
        (await h.database.rows<{ total: number }>(
            `SELECT count(*)::int AS total FROM health_reports WHERE user_id = '${userId}'`
        ))[0]?.total;
    const countCreateReceipts = async (userId: string) =>
        (await h.database.rows<{ total: number }>(
            `SELECT count(*)::int AS total FROM health_report_sync_mutations
             WHERE user_id = '${userId}' AND operation = 'report.create'`
        ))[0]?.total;

    it("answers the same create under a NEW mutationId as already applied, with one row and one receipt", async () => {
        const user = await h.createUser();
        const id = "report_asession0001_1a2b3c4d";

        const first = await h.request("POST", REPORTS, user, create(id));
        assert.equal(first.statusCode, 201, first.body);
        assert.equal(first.json().results[0].replayed, false);

        // The client lost its receipt and queued the create anew: a different mutationId, a later createdAt.
        const again = await h.request("POST", REPORTS, user, create(id, { createdAt: "2099-01-01T00:00:00.000Z" }));
        assert.equal(again.statusCode, 201, again.body);
        const repeated = again.json().results[0];
        assert.equal(repeated.replayed, true);
        assert.equal(repeated.entityId, id);
        assert.equal(repeated.version, first.json().results[0].version);

        assert.equal(await countReports(user.id), 1, "still one report");
        assert.equal(await countCreateReceipts(user.id), 1, "the repeat is not a second create");
        assert.equal((await h.request("GET", REPORTS, user)).json().items.length, 1);
    });

    it("does not spend the free daily allowance on a repeat, even when the allowance is used up", async () => {
        const user = await h.createUser();
        const ids = ["report_aaaaaaaa01_00000001", "report_aaaaaaaa02_00000001", "report_aaaaaaaa03_00000001"];
        for (const id of ids) assert.equal((await h.request("POST", REPORTS, user, create(id))).statusCode, 201);

        // 3 of 3 used: a repeat of an existing assessment is still answered, a genuinely new one is refused.
        const repeat = await h.request("POST", REPORTS, user, create(ids[2]!));
        assert.equal(repeat.statusCode, 201, repeat.body);
        assert.equal(repeat.json().results[0].replayed, true);
        const fourth = await h.request("POST", REPORTS, user, create("report_aaaaaaaa04_00000001"));
        assert.equal(fourth.statusCode, 403);
        assert.equal(await countReports(user.id), 3);
        assert.equal(await countCreateReceipts(user.id), 3);
    });

    it("repeats inside one batch and across batches leave a single row", async () => {
        const user = await h.createUser();
        const id = "report_asession0002_1a2b3c4d";
        const batch = await h.request("POST", MUTATIONS, user, {
            mutations: [
                { ...create(id), type: "report.create" },
                { ...create(id), type: "report.create" },
            ],
        });
        assert.equal(batch.statusCode, 200, batch.body);
        assert.deepEqual(batch.json().results.map((result: { replayed: boolean }) => result.replayed), [false, true]);
        assert.equal(await countReports(user.id), 1);
    });

    it("still refuses a DIFFERENT report that takes an existing id", async () => {
        const user = await h.createUser();
        const id = "report_asession0003_1a2b3c4d";
        assert.equal((await h.request("POST", REPORTS, user, create(id))).statusCode, 201);

        for (const changed of [
            { userName: "Someone Else" },
            { title: "Another title" },
            { answers: [{ questionId: 1, text: "Often", points: 5 }] },
            { reportData: { name: "Dana", age: "52", healthAge: 60 } },
            { date: "2001-02-03" },
        ]) {
            const conflict = await h.request("POST", REPORTS, user, create(id, changed));
            assert.equal(conflict.statusCode, 409, `${JSON.stringify(changed)}: ${conflict.body}`);
        }
        assert.equal(await countReports(user.id), 1);
    });

    it("never treats a deleted report as a repeat: its id stays taken", async () => {
        const user = await h.createUser();
        const id = "report_asession0004_1a2b3c4d";
        const created = await h.request("POST", REPORTS, user, create(id));
        const deleted = await h.request("POST", MUTATIONS, user, {
            mutations: [{
                type: "report.delete", mutationId: randomUUID(), id,
                expectedVersion: created.json().results[0].version,
            }],
        });
        assert.equal(deleted.statusCode, 200, deleted.body);

        const again = await h.request("POST", REPORTS, user, create(id));
        assert.equal(again.statusCode, 409, again.body);
    });

    it("keeps each account's ids separate: the same id under another account is its own report", async () => {
        const first = await h.createUser();
        const second = await h.createUser();
        const id = "report_asession0005_1a2b3c4d";
        const a = await h.request("POST", REPORTS, first, create(id));
        const b = await h.request("POST", REPORTS, second, create(id, { userName: "Sam" }));
        assert.equal(a.statusCode, 201, a.body);
        assert.equal(b.statusCode, 201, b.body);
        assert.equal(b.json().results[0].replayed, false);
        assert.equal(await countReports(first.id), 1);
        assert.equal(await countReports(second.id), 1);
        // Another account's copy is never revealed by a repeat from the first.
        const read = await h.request("GET", `${REPORTS}/${id}`, first);
        assert.equal(read.json().userName, "Dana");
    });

    it("a different assessment (a different id) is a new report, as before", async () => {
        const user = await h.createUser();
        assert.equal((await h.request("POST", REPORTS, user, create("report_asession0006_1a2b3c4d"))).statusCode, 201);
        const next = await h.request("POST", REPORTS, user, create("report_asession0007_1a2b3c4d"));
        assert.equal(next.statusCode, 201, next.body);
        assert.equal(next.json().results[0].replayed, false);
        assert.equal(await countReports(user.id), 2);
    });
});
