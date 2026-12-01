import "../shopify/shopify.test-env";

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { createTestDatabase, type TestDatabase } from "../shopify/shopify.pglite.test-env";
import { buildRecoveryReport } from "./revenuecat.recovery-report";

let database: TestDatabase;
before(async () => {
    database = await createTestDatabase();
});
after(async () => {
    await database.close();
});

describe("recovery report for purchases made while signed out", () => {
    it("lists unclaimed purchases and suspicious unverified records, and only ever reads", async () => {
        const [user] = await database.rows<{ id: string }>(
            `INSERT INTO users (name, email, password_hash, status) VALUES ('A', 'a@example.com', 'x', 'active') RETURNING id`
        );
        await database.exec(`
            INSERT INTO store_entitlements (platform, store, original_transaction_id, expires_at, is_active, owner_user_id, status, rc_app_user_id, last_verified_at)
              VALUES ('ios', 'app_store', 'ANON', now() + interval '100 days', true, NULL, 'active', '$RCAnonymousID:abc', now());
            INSERT INTO store_entitlements (platform, store, original_transaction_id, expires_at, is_active, owner_user_id, status)
              VALUES ('ios', 'app_store', 'LEGACY-FINE', now() + interval '100 days', true, '${user!.id}', 'active'),
                     ('ios', 'app_store', 'LEGACY-ODD', now() + interval '9000 days', true, '${user!.id}', 'active');
            INSERT INTO billing_events (provider, event_id, event_type, payload_json, status) VALUES ('revenuecat', 'e1', 'INITIAL_PURCHASE', '{}', 'orphaned');
        `);

        const statements: string[] = [];
        const report = await buildRecoveryReport(async (sql) => {
            statements.push(sql);
            return database.rows(sql) as never;
        });

        assert.ok(statements.length > 0);
        for (const statement of statements) assert.match(statement.trim(), /^SELECT/i, "read-only");

        assert.equal(report.orphanedPurchases.length, 1);
        assert.equal(report.orphanedPurchases[0]!.boughtAs, "anonymous");
        assert.equal(report.unverifiedEntitlements.length, 2);
        assert.deepEqual(
            report.unverifiedEntitlements.filter((entry) => entry.suspicious).map((entry) => entry.reason),
            ["ends more than 400 days from now"]
        );
        assert.deepEqual(report.eventsLast7Days, { orphaned: 1 });

        // The report changed nothing.
        const after = await database.rows(`SELECT owner_user_id FROM store_entitlements WHERE original_transaction_id = 'ANON'`);
        assert.deepEqual(after, [{ owner_user_id: null }]);
    });
});
