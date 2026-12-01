/**
 * Read-only subscription recovery report. Run against the database you point DATABASE_URL at:
 *
 *   pnpm entitlements:report            (prints JSON)
 *
 * SELECT statements only. It never changes data. See docs/SUBSCRIPTION_VERIFICATION.md.
 */
import { Pool } from "pg";

import { buildRecoveryReport } from "../src/modules/revenuecat/revenuecat.recovery-report";

async function main() {
    if (!process.env.DATABASE_URL) {
        console.error("DATABASE_URL is not set.");
        process.exit(1);
    }

    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    try {
        // A read-only transaction: even a mistake in this script could not write.
        const client = await pool.connect();
        try {
            await client.query("BEGIN READ ONLY");
            const report = await buildRecoveryReport(async (sql) => (await client.query(sql)).rows as never);
            await client.query("ROLLBACK");
            console.log(JSON.stringify(report, null, 2));
        } finally {
            client.release();
        }
    } finally {
        await pool.end();
    }
}

main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
});
