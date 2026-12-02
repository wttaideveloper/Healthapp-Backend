/**
 * Migration 0012 (subscription verification columns), exercised on a database that ALREADY holds customers' billing data.
 *
 * In-memory Postgres (PGlite) only. A throwaway database is built from the project's earlier migrations, populated with
 * the kinds of rows production holds, and then upgraded. Nothing here connects to a real database or reads a connection
 * string, and no migration is run anywhere else.
 */
import "../shopify/shopify.test-env";

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { before, describe, it } from "node:test";

import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";

const MIGRATIONS_DIR = path.resolve(__dirname, "../../../migrations");
const TAG = "0012_subscription_verification";
const SQL_FILE = path.join(MIGRATIONS_DIR, `${TAG}.sql`);

const statementsOf = (text: string): string[] =>
    text
        .split("--> statement-breakpoint")
        .map((statement) => statement.replace(/^(--.*\n)+/gm, "").trim())
        .filter((statement) => statement.length > 0);

/**
 * A copy of the project's migrations up to, but NOT including, 0012: the "before" state. Later migrations are left out
 * too, because they build on 0012 (0013's view reads the columns 0012 adds).
 */
function copyMigrationsWithout0012(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "healthage-migrations-0012-"));
    fs.cpSync(MIGRATIONS_DIR, dir, { recursive: true });
    const journalPath = path.join(dir, "meta", "_journal.json");
    const journal = JSON.parse(fs.readFileSync(journalPath, "utf8")) as { entries: Array<{ idx: number; tag: string }> };
    const cutoff = journal.entries.find((entry) => entry.tag === TAG)!.idx;
    for (const entry of journal.entries.filter((candidate) => candidate.idx >= cutoff)) {
        fs.rmSync(path.join(dir, `${entry.tag}.sql`));
    }
    journal.entries = journal.entries.filter((entry) => entry.idx < cutoff);
    fs.writeFileSync(journalPath, JSON.stringify(journal, null, 2));
    return dir;
}

describe("migration 0012: files and journal", () => {
    const journal = JSON.parse(fs.readFileSync(path.join(MIGRATIONS_DIR, "meta", "_journal.json"), "utf8")) as {
        entries: Array<{ idx: number; when: number; tag: string }>;
    };

    it("is journalled after every earlier migration, with a later timestamp (drizzle skips an older one)", () => {
        const index = journal.entries.findIndex((entry) => entry.tag === TAG);
        assert.ok(index > 0, "listed in the journal");
        assert.ok(journal.entries[index]!.when > journal.entries[index - 1]!.when);
        assert.equal(journal.entries[index]!.idx, journal.entries[index - 1]!.idx + 1);
        // Whatever comes after it is later still, in order.
        for (let next = index + 1; next < journal.entries.length; next += 1) {
            assert.ok(journal.entries[next]!.when > journal.entries[next - 1]!.when, journal.entries[next]!.tag);
        }
    });

    it("is additive only: it adds columns and one index, and never drops, renames or deletes", () => {
        const sql = statementsOf(fs.readFileSync(SQL_FILE, "utf8"));
        for (const statement of sql) {
            assert.doesNotMatch(statement, /\bDROP\b/i, statement);
            assert.doesNotMatch(statement, /\bTRUNCATE\b/i, statement);
            assert.doesNotMatch(statement, /\bDELETE\b/i, statement);
            assert.doesNotMatch(statement, /RENAME/i, statement);
            assert.doesNotMatch(statement, /ALTER COLUMN/i, statement);
        }
        const adds = sql.filter((statement) => /^ALTER TABLE .* ADD COLUMN/i.test(statement));
        assert.equal(adds.length, 12, "8 on store_entitlements, 3 on billing_events, 1 on stripe_subscriptions");
        // Every new column can be added to a table that already has rows, without a default the application must supply.
        for (const add of adds) {
            assert.ok(!/NOT NULL/i.test(add) || /DEFAULT/i.test(add), `NOT NULL needs a DEFAULT: ${add}`);
        }
    });
});

describe("migration 0012 applied to a database that already holds billing data", () => {
    let client: PGlite;

    const USER_A = "11111111-1111-4111-8111-111111111111";
    const USER_B = "22222222-2222-4222-8222-222222222222";

    before(async () => {
        client = new PGlite();
        const db = drizzle(client);
        await migrate(db, { migrationsFolder: copyMigrationsWithout0012() });

        await client.exec(`
            INSERT INTO users (id, name, email, password_hash, status) VALUES
              ('${USER_A}', 'A', 'a@example.com', 'x', 'active'),
              ('${USER_B}', 'B', 'b@example.com', 'x', 'active');

            INSERT INTO store_entitlements (platform, store, original_transaction_id, latest_transaction_id, product_id, entitlement_id, expires_at, is_active, owner_user_id, status, created_at)
            VALUES
              ('ios', 'app_store', 'ORIG-OWNED', 'LATEST-OWNED', 'healthage_pro_annual', 'pro', '2027-03-01T00:00:00Z', true,  '${USER_A}', 'active', '2026-03-01T00:00:00Z'),
              ('android', 'play_store', 'ORIG-UNOWNED', 'ORIG-UNOWNED', 'healthage_pro_annual', 'pro', '2027-04-01T00:00:00Z', true, NULL, 'active', '2026-04-01T00:00:00Z'),
              ('ios', 'app_store', 'ORIG-EXPIRED', 'ORIG-EXPIRED', 'healthage_pro_annual', 'pro', '2026-01-01T00:00:00Z', false, '${USER_B}', 'expired', '2025-01-01T00:00:00Z');

            INSERT INTO revenuecat_subscriptions (user_id, app_user_id, platform, entitlement_id, is_active, auto_renewing, expires_at, original_transaction_id)
            VALUES ('${USER_A}', '${USER_A}', 'ios', 'pro', true, true, '2027-03-01T00:00:00Z', 'ORIG-OWNED'),
                   ('${USER_B}', '${USER_B}', 'ios', 'pro', false, false, '2026-01-01T00:00:00Z', 'ORIG-EXPIRED');

            INSERT INTO billing_events (provider, event_id, event_type, payload_json) VALUES ('stripe', 'evt_old', 'customer.subscription.updated', '{"a":1}');

            INSERT INTO stripe_customers (user_id, stripe_customer_id) VALUES ('${USER_A}', 'cus_old');
            INSERT INTO stripe_subscriptions (user_id, stripe_customer_id, stripe_subscription_id, status, provider_status, current_period_end)
            VALUES ('${USER_A}', 'cus_old', 'sub_old', 'active', 'active', '2027-02-01T00:00:00Z');
        `);

        // The upgrade itself: the project's real migrations folder, which now includes 0012.
        await migrate(db, { migrationsFolder: MIGRATIONS_DIR });
    });

    const rows = async <T = Record<string, any>>(query: string): Promise<T[]> => (await client.query<T>(query)).rows;

    it("keeps every existing row and every existing value", async () => {
        const entitlements = await rows(`SELECT * FROM store_entitlements ORDER BY original_transaction_id`);
        assert.equal(entitlements.length, 3);
        const owned = entitlements.find((row) => row.original_transaction_id === "ORIG-OWNED")!;
        assert.equal(owned.owner_user_id, USER_A);
        assert.equal(owned.latest_transaction_id, "LATEST-OWNED");
        assert.equal(owned.status, "active");
        assert.equal(owned.is_active, true);
        assert.equal(new Date(owned.expires_at).toISOString(), "2027-03-01T00:00:00.000Z");

        const unowned = entitlements.find((row) => row.original_transaction_id === "ORIG-UNOWNED")!;
        assert.equal(unowned.owner_user_id, null, "an unowned purchase stays unowned");

        assert.equal((await rows(`SELECT * FROM revenuecat_subscriptions`)).length, 2);
        assert.equal((await rows(`SELECT * FROM stripe_subscriptions`)).length, 1);
        assert.equal((await rows(`SELECT * FROM stripe_customers`)).length, 1);
        assert.equal((await rows(`SELECT * FROM billing_events`)).length, 1);
        assert.equal((await rows(`SELECT * FROM users`)).length, 2);
    });

    it("marks existing rows as NOT server-verified, so they are honoured but upgraded on first verification", async () => {
        const entitlements = await rows(`SELECT last_verified_at, last_verified_source FROM store_entitlements`);
        for (const row of entitlements) {
            assert.equal(row.last_verified_at, null);
            assert.equal(row.last_verified_source, null);
        }
        const [stripeRow] = await rows(`SELECT last_verified_at FROM stripe_subscriptions`);
        assert.equal(stripeRow!.last_verified_at, null);
    });

    it("carries over what was already known: owner claim time and auto-renew", async () => {
        const entitlements = await rows(`SELECT original_transaction_id, owner_claimed_at, auto_renewing, created_at FROM store_entitlements`);
        const owned = entitlements.find((row) => row.original_transaction_id === "ORIG-OWNED")!;
        assert.equal(new Date(owned.owner_claimed_at).toISOString(), new Date(owned.created_at).toISOString());
        assert.equal(owned.auto_renewing, true, "taken from the account's existing RevenueCat summary");
        const unowned = entitlements.find((row) => row.original_transaction_id === "ORIG-UNOWNED")!;
        assert.equal(unowned.owner_claimed_at, null);
        assert.equal(unowned.auto_renewing, false);
    });

    it("gives new columns safe defaults and billing events a status", async () => {
        const [row] = await rows(`SELECT is_sandbox, revoked_at, grace_period_expires_at, rc_app_user_id FROM store_entitlements WHERE original_transaction_id = 'ORIG-OWNED'`);
        assert.equal(row!.is_sandbox, false);
        assert.equal(row!.revoked_at, null);
        assert.equal(row!.grace_period_expires_at, null);
        assert.equal(row!.rc_app_user_id, null);

        const [event] = await rows(`SELECT status, detail, user_id FROM billing_events`);
        assert.equal(event!.status, "processed");
        assert.equal(event!.detail, null);
        assert.equal(event!.user_id, null);
    });

    it("does not change anyone's access: the same rows still grant exactly what they granted before", async () => {
        const active = await rows(
            `SELECT original_transaction_id FROM store_entitlements WHERE is_active AND (expires_at IS NULL OR expires_at > '2026-12-02T00:00:00Z') ORDER BY 1`
        );
        assert.deepEqual(active.map((row) => row.original_transaction_id), ["ORIG-OWNED", "ORIG-UNOWNED"]);
    });

    it("keeps the ownership guarantees: one row per purchase, and the new lookup index exists", async () => {
        await assert.rejects(
            client.exec(`INSERT INTO store_entitlements (platform, store, original_transaction_id) VALUES ('ios', 'app_store', 'ORIG-OWNED')`)
        );
        const indexes = await rows<{ indexname: string }>(`SELECT indexname FROM pg_indexes WHERE tablename = 'store_entitlements'`);
        assert.ok(indexes.some((index) => index.indexname === "idx_store_entitlements_store_latest_tx"));
        assert.ok(indexes.some((index) => index.indexname === "store_entitlements_store_original_tx_unique"));
    });

    it("the previous application version still works against the migrated schema (rollback-safe)", async () => {
        // The old code wrote store_entitlements with exactly the columns it knew; every new column has a default or is nullable.
        await client.exec(
            `INSERT INTO store_entitlements (platform, store, original_transaction_id, latest_transaction_id, product_id, entitlement_id, expires_at, is_active, owner_user_id, status, last_seen_at)
             VALUES ('ios', 'app_store', 'OLD-CODE-WRITE', 'OLD-CODE-WRITE', 'p', 'pro', now() + interval '1 day', true, '${USER_A}', 'active', now())`
        );
        const [row] = await rows(`SELECT auto_renewing, is_sandbox FROM store_entitlements WHERE original_transaction_id = 'OLD-CODE-WRITE'`);
        assert.equal(row!.auto_renewing, false);
        assert.equal(row!.is_sandbox, false);
        await client.exec(`INSERT INTO billing_events (provider, event_id, event_type, payload_json) VALUES ('revenuecat', 'old-code', 'client_sync.purchase', '{}')`);
    });
});
