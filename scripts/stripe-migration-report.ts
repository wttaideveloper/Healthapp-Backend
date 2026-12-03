/**
 * Read-only report of the accounts with Stripe records: what the configured key can see, which customer bindings would be
 * replaced at the next checkout, and which subscriptions grant Pro under the configured settings.
 *
 *   pnpm stripe:report                                  the current environment
 *   pnpm stripe:report -- --config=.env.stripe-live     a preview under a prepared Live file
 *
 * The database is read inside a READ ONLY transaction; Stripe is only asked to retrieve. Prints ids, never a key or an email.
 * Exit code 1 when an id listed in STRIPE_TEST_ACCESS_SUBSCRIPTION_IDS would not keep its access.
 */
import { applyStripeConfigFile } from "./stripe-config-file";

async function main() {
    const file = applyStripeConfigFile();

    const { default: Stripe } = await import("stripe");
    const { Pool } = await import("pg");
    const { env } = await import("../src/config/env");
    const { readStripeSettingsSource, resolveStripeSettings } = await import("../src/modules/stripe/stripe.mode");
    const { buildStripeMigrationReport } = await import("../src/modules/stripe/stripe.migration-report");

    if (!env.STRIPE_SECRET_KEY) {
        console.error("STRIPE_SECRET_KEY is not set.");
        process.exit(1);
    }
    const settings = resolveStripeSettings(readStripeSettingsSource());
    const pool = new Pool({ connectionString: env.DATABASE_URL });
    try {
        const client = await pool.connect();
        try {
            // A read-only transaction: even a mistake in this script could not write.
            await client.query("BEGIN READ ONLY");
            const report = await buildStripeMigrationReport({
                query: async (sql) => (await client.query(sql)).rows as never,
                stripe: new Stripe(env.STRIPE_SECRET_KEY),
                settings,
            });
            await client.query("ROLLBACK");

            console.log(`Settings: ${file ?? "current environment"} (${report.mode} mode)`);
            for (const problem of settings.problems) console.log(`CONFIG  ${problem}`);
            console.log(`\nSubscriptions (${report.subscriptions.length})`);
            for (const row of report.subscriptions) {
                console.log(`  ${row.subscriptionId}  user ${row.userId}  ${row.status}  livemode=${row.livemode}  ends ${row.periodEnd ?? "NO END DATE"}  -> ${row.access}`);
            }
            console.log(`\nListed test grants (${report.testGrants.length})`);
            for (const grant of report.testGrants) {
                console.log(`  ${grant.subscriptionId}  ${grant.keepsAccess ? "KEEPS ACCESS" : "NO ACCESS"}  ends ${grant.periodEnd ?? "-"}  (${grant.detail})`);
                if (!grant.keepsAccess) process.exitCode = 1;
            }
            console.log(`\nCustomers (${report.customers.length})`);
            for (const row of report.customers) {
                console.log(`  ${row.customerId}  user ${row.userId}  ${row.inStripe}  -> next checkout ${row.nextCheckout}`);
            }
        } finally {
            client.release();
        }
    } finally {
        await pool.end();
    }
}

main().catch((error) => {
    console.error("The report could not run:", error instanceof Error ? error.message.replace(/\b(sk|rk|whsec)_[A-Za-z0-9_*]+/g, "$1_[redacted]") : String(error));
    process.exit(1);
});
