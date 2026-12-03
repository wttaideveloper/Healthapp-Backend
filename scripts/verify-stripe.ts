/**
 * Read-only readiness check of a Stripe configuration: key mode, account, both yearly Prices (49.00 and 1.00 USD), the
 * webhook endpoint with its address and events, the billing portal and the return addresses.
 *
 *   pnpm stripe:verify                                  the current environment, expecting Live mode
 *   pnpm stripe:verify -- --config=.env.stripe-live     a prepared Live file, before switching anything
 *   pnpm stripe:verify -- --expect=test                 expect Test mode instead
 *   pnpm stripe:verify -- --allow-promotion             while a temporary-price promotion is meant to be on
 *
 * Live mode also needs STRIPE_EXPECTED_ACCOUNT_ID and STRIPE_EXPECTED_WEBHOOK_URL. It retrieves and lists only: nothing is
 * created, changed or charged, and no key is printed. Exit code 0 only when nothing failed. See STRIPE_LIVE_MIGRATION.md.
 */
import { applyStripeConfigFile } from "./stripe-config-file";

async function main() {
    const file = applyStripeConfigFile();
    const expected = process.argv.includes("--expect=test") ? "test" : "live";

    // Imported only now, so the configuration is read after the file was applied.
    const { default: Stripe } = await import("stripe");
    const { env } = await import("../src/config/env");
    const { checkStripeReadiness, readinessSettings } = await import("../src/modules/stripe/stripe.readiness");

    if (!env.STRIPE_SECRET_KEY) {
        console.error("STRIPE_SECRET_KEY is not set.");
        process.exit(1);
    }

    console.log(`Checking ${file ? `the settings in ${file}` : "the current environment"} for ${expected.toUpperCase()} mode`);

    const findings = await checkStripeReadiness({
        stripe: new Stripe(env.STRIPE_SECRET_KEY),
        expectedMode: expected,
        settings: readinessSettings(env),
        allowPromotion: process.argv.includes("--allow-promotion"),
        sdkApiVersion: Stripe.API_VERSION,
    });

    for (const finding of findings) console.log(`${finding.level.toUpperCase().padEnd(5)} ${finding.check}: ${finding.detail}`);
    const failed = findings.filter((finding) => finding.level === "fail").length;
    console.log(failed === 0 ? "\nNo failures." : `\n${failed} check(s) FAILED. Do not switch until they pass.`);
    process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => {
    console.error("The check could not run:", error instanceof Error ? error.message.replace(/\b(sk|rk|whsec)_[A-Za-z0-9_*]+/g, "$1_[redacted]") : String(error));
    process.exit(1);
});
