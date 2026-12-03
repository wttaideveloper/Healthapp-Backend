import type Stripe from "stripe";

import type { env } from "@config/env";
import { DEFAULT_REGULAR_AMOUNT, DEFAULT_TEMPORARY_AMOUNT, parseAmountMinor, readPricingSettings, type PricingSettings } from "@modules/pricing/pricing.config";
import { findStripePriceProblems } from "@modules/pricing/pricing.stripe";

import { keyModeOf, resolveStripeSettings, TEST_MODE_ON_PRODUCTION, type StripeMode } from "./stripe.mode";

/**
 * Is a Stripe configuration ready to take payments? Used by scripts/verify-stripe.ts before (and after) switching mode.
 *
 * It fails rather than skips: whatever it cannot confirm (no expected account, no expected webhook address, a Price that is
 * not configured) is a failure in Live mode, so "No failures" means every item below was actually checked.
 *
 * READ ONLY: it retrieves and lists. It creates, changes and charges nothing. No secret ever appears in a finding.
 */

/** Every event the webhook handler acts on (see planStripeEvent). The endpoint in Stripe must send all of them. */
export const REQUIRED_WEBHOOK_EVENTS = [
    "checkout.session.completed",
    "customer.subscription.created",
    "customer.subscription.updated",
    "customer.subscription.deleted",
    "invoice.paid",
    "invoice.payment_failed",
    "charge.refunded",
    "charge.dispute.created",
] as const;

export const WEBHOOK_PATH = "/api/v1/stripe/webhook";
/** From this API version on, an invoice names its subscription under `parent`, which is where the handler reads it. */
export const MINIMUM_WEBHOOK_API_VERSION = "2025-03-31";

/** What the two yearly USD Prices must charge, in cents. Changing a price on purpose means changing it here too. */
export const REQUIRED_PRICE_MINOR = {
    regular: parseAmountMinor(DEFAULT_REGULAR_AMOUNT)!,
    temporary: parseAmountMinor(DEFAULT_TEMPORARY_AMOUNT)!,
} as const;

export type Finding = { level: "ok" | "warn" | "fail"; check: string; detail: string };

/** The settings being checked, as written (comments already removed by config/env.ts). */
export type ReadinessSettings = {
    nodeEnv: string;
    mode?: string | undefined;
    secretKey?: string | undefined;
    webhookSecret?: string | undefined;
    testAccessSubscriptionIds?: string | undefined;
    expectedAccountId?: string | undefined;
    expectedWebhookUrl?: string | undefined;
    pricing: PricingSettings;
    successUrl?: string | undefined;
    cancelUrl?: string | undefined;
    portalReturnUrl?: string | undefined;
};

export function readinessSettings(source: typeof env): ReadinessSettings {
    return {
        nodeEnv: source.NODE_ENV,
        mode: source.STRIPE_MODE,
        secretKey: source.STRIPE_SECRET_KEY,
        webhookSecret: source.STRIPE_WEBHOOK_SECRET,
        testAccessSubscriptionIds: source.STRIPE_TEST_ACCESS_SUBSCRIPTION_IDS,
        expectedAccountId: source.STRIPE_EXPECTED_ACCOUNT_ID,
        expectedWebhookUrl: source.STRIPE_EXPECTED_WEBHOOK_URL,
        pricing: readPricingSettings(source),
        successUrl: source.STRIPE_SUCCESS_URL,
        cancelUrl: source.STRIPE_CANCEL_URL,
        portalReturnUrl: source.STRIPE_BILLING_PORTAL_RETURN_URL,
    };
}

export type ReadinessInput = {
    stripe: Stripe;
    /** The mode being prepared. */
    expectedMode: StripeMode;
    settings: ReadinessSettings;
    /** Only for a check run while a promotion is meant to be on. Otherwise a switched-on temporary price is a failure. */
    allowPromotion?: boolean;
    sdkApiVersion: string;
};

/** Stripe's messages can echo part of a key. Anything that looks like one is removed before it is shown. */
export const redact = (text: string): string => text.replace(/\b(sk|rk|whsec)_[A-Za-z0-9_*]+/g, "$1_[redacted]");

const messageOf = (error: unknown): string => redact(error instanceof Error ? error.message : String(error));

const isMissingResource = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === "resource_missing";

/** An endpoint address in one spelling (scheme and host in lower case, no default port). null when it is not an address. */
function addressOf(value: string): URL | null {
    try {
        return new URL(value);
    } catch {
        return null;
    }
}

/** Why an address cannot be the production webhook address; null when it can. */
function expectedWebhookProblem(value: string, live: boolean): string | null {
    const url = addressOf(value);
    if (!url) return "is not an address";
    if (url.pathname !== WEBHOOK_PATH || url.search || url.hash) return `must end in exactly ${WEBHOOK_PATH}`;
    if (live && url.protocol !== "https:") return "must start with https://";
    if (live && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return "must name the public production host";
    return null;
}

export async function checkStripeReadiness(input: ReadinessInput): Promise<Finding[]> {
    const { stripe, expectedMode, settings } = input;
    const live = expectedMode === "live";
    const findings: Finding[] = [];
    const add = (level: Finding["level"], check: string, detail: string) => findings.push({ level, check, detail });
    /** What cannot be confirmed fails a Live check and is only mentioned for a Test one. */
    const unconfirmed = (check: string, detail: string) => add(live ? "fail" : "warn", check, detail);
    const guarded = async (check: string, action: () => Promise<void>) => {
        try {
            await action();
        } catch (error) {
            add("fail", check, messageOf(error));
        }
    };

    /* ---- the settings themselves ---- */
    const keyMode = keyModeOf(settings.secretKey);
    if (keyMode === expectedMode) add("ok", "secret key", `is a ${expectedMode}-mode key`);
    else add("fail", "secret key", keyMode ? `is a ${keyMode}-mode key, not ${expectedMode}` : "is missing or not a recognised Stripe secret key");

    const resolved = resolveStripeSettings(settings);
    if (resolved.mode === expectedMode) add("ok", "STRIPE_MODE", `resolves to ${expectedMode}`);
    else add("fail", "STRIPE_MODE", `resolves to ${resolved.mode}, not ${expectedMode}`);
    for (const problem of resolved.problems) {
        if (problem !== TEST_MODE_ON_PRODUCTION && problem !== resolved.keyProblem) add("fail", "setting", problem);
    }

    if (settings.webhookSecret?.startsWith("whsec_")) {
        add("ok", "webhook signing secret", "is set (format only: Stripe cannot be asked about it, so confirm it by checking a delivered event)");
    } else add("fail", "webhook signing secret", "STRIPE_WEBHOOK_SECRET is missing or does not start with whsec_");

    /* ---- the account ---- */
    await guarded("account", async () => {
        const account = await stripe.accounts.retrieveCurrent();
        const expected = settings.expectedAccountId?.trim();
        if (!expected) unconfirmed("account", `STRIPE_EXPECTED_ACCOUNT_ID is not set, so the account is not confirmed (the key belongs to ${account.id})`);
        else if (account.id !== expected) add("fail", "account", `the key belongs to ${account.id}, not to the expected ${expected}`);
        else add("ok", "account", `${account.id} is the expected account`);
        if (live && !account.charges_enabled) add("fail", "account", `${account.id} cannot take live charges yet (activate it in Stripe)`);
    });

    /* ---- the prices: both must be usable now, even though the temporary one is switched off ---- */
    const prices = [
        { which: "regular", variable: "STRIPE_PRICE_ID_ANNUAL", amountVariable: "PRICING_ANNUAL_REGULAR_AMOUNT", id: settings.pricing.regularPriceId?.trim(), amount: settings.pricing.regularAmount, required: REQUIRED_PRICE_MINOR.regular },
        { which: "temporary", variable: "STRIPE_PRICE_ID_ANNUAL_TEMPORARY", amountVariable: "PRICING_ANNUAL_TEMPORARY_AMOUNT", id: settings.pricing.temporaryPriceId?.trim(), amount: settings.pricing.temporaryAmount, required: REQUIRED_PRICE_MINOR.temporary },
    ] as const;
    if (prices[0].id && prices[0].id === prices[1].id) {
        add("fail", "price ids", `${prices[0].variable} and ${prices[1].variable} are the same Price`);
    }
    for (const price of prices) {
        const required = (price.required / 100).toFixed(2);
        if (price.amount !== undefined && parseAmountMinor(price.amount) !== price.required) {
            add("fail", `${price.which} amount`, `${price.amountVariable} must be ${required} (or unset)`);
        }
        const label = `${price.which} price ${price.id ?? "(not set)"}`;
        if (!price.id) {
            add("fail", label, `${price.variable} is not set`);
            continue;
        }
        const priceId = price.id;
        await guarded(label, async () => {
            const stored = await stripe.prices.retrieve(priceId).catch((error: unknown) => {
                if (isMissingResource(error)) return null;
                throw error;
            });
            const problems = await findStripePriceProblems(stripe, priceId, price.required);
            if (stored && stored.livemode !== live) problems.push(`it is a ${stored.livemode ? "live" : "test"}-mode Price`);
            if (problems.length === 0) add("ok", label, `${required} USD per year, ${expectedMode} mode`);
            else add("fail", label, problems.join("; "));
        });
    }

    const promotion = settings.pricing.temporaryEnabled?.trim().toLowerCase() ?? "";
    if (promotion === "true") {
        add(input.allowPromotion ? "warn" : "fail", "temporary pricing", `PRICING_TEMPORARY_ENABLED is on: the temporary price would be charged${input.allowPromotion ? "" : " (keep it false; --allow-promotion if a promotion is meant to be running)"}`);
    } else if (promotion === "" || promotion === "false") add("ok", "temporary pricing", "is off");
    else add("fail", "temporary pricing", 'PRICING_TEMPORARY_ENABLED must be "true" or "false"');

    /* ---- the webhook endpoint ---- */
    const expectedUrl = settings.expectedWebhookUrl?.trim();
    const expectedUrlProblem = expectedUrl ? expectedWebhookProblem(expectedUrl, live) : null;
    if (!expectedUrl) unconfirmed("webhook address", "STRIPE_EXPECTED_WEBHOOK_URL is not set, so the endpoint's host is not confirmed");
    else if (expectedUrlProblem) add("fail", "webhook address", `STRIPE_EXPECTED_WEBHOOK_URL ${expectedUrlProblem}`);

    await guarded("webhook endpoint", async () => {
        const all = (await stripe.webhookEndpoints.list({ limit: 100 })).data;
        const onOurPath = all.filter((endpoint) => addressOf(endpoint.url)?.pathname.replace(/\/$/, "") === WEBHOOK_PATH);
        const wanted = expectedUrl && !expectedUrlProblem ? addressOf(expectedUrl)!.href : null;
        const checked = wanted ? all.filter((endpoint) => addressOf(endpoint.url)?.href === wanted) : onOurPath;

        if (checked.length === 0) {
            const found = onOurPath.map((endpoint) => endpoint.url).join(", ") || "none";
            add("fail", "webhook endpoint", `no endpoint ${wanted ? `with the address ${wanted}` : `ending in ${WEBHOOK_PATH}`} exists in this mode (on that path: ${found})`);
            return;
        }
        if (checked.length > 1) add("warn", "webhook endpoint", `${checked.length} endpoints have this address; the server holds only one signing secret`);
        for (const endpoint of onOurPath) {
            if (!checked.includes(endpoint) && endpoint.status === "enabled") add("warn", `webhook ${endpoint.url}`, "also points at the webhook path, on another address: disable it unless it is meant to be there");
        }
        for (const endpoint of checked) {
            const label = `webhook ${endpoint.url}`;
            const problems: string[] = [];
            if (endpoint.livemode !== live) problems.push(`belongs to ${endpoint.livemode ? "live" : "test"} mode`);
            if (endpoint.status !== "enabled") problems.push(`is ${endpoint.status}`);
            const missing = endpoint.enabled_events.includes("*") ? [] : REQUIRED_WEBHOOK_EVENTS.filter((event) => !endpoint.enabled_events.includes(event));
            if (missing.length > 0) problems.push(`does not send: ${missing.join(", ")}`);
            if (endpoint.api_version && endpoint.api_version.slice(0, 10) < MINIMUM_WEBHOOK_API_VERSION) {
                problems.push(`uses API version ${endpoint.api_version}, older than ${MINIMUM_WEBHOOK_API_VERSION}: invoice events would be ignored`);
            }
            if (problems.length > 0) add("fail", label, problems.join("; "));
            else add("ok", label, "has the expected address and sends all required events");
            if (!endpoint.api_version) add("warn", label, `uses the account's default API version; confirm it is ${MINIMUM_WEBHOOK_API_VERSION} or newer`);
            else if (endpoint.api_version !== input.sdkApiVersion) add("warn", label, `uses API version ${endpoint.api_version}; the server library uses ${input.sdkApiVersion}`);
        }
    });

    /* ---- the billing portal ---- */
    await guarded("billing portal", async () => {
        const configurations = (await stripe.billingPortal.configurations.list({ active: true, limit: 100 })).data;
        if (configurations.some((configuration) => configuration.is_default)) add("ok", "billing portal", "has an active default configuration");
        else add("fail", "billing portal", `no active default configuration in ${expectedMode} mode (save the Customer portal settings in Stripe)`);
    });

    /* ---- return addresses ---- */
    for (const [name, value] of [
        ["STRIPE_SUCCESS_URL", settings.successUrl],
        ["STRIPE_CANCEL_URL", settings.cancelUrl],
        ["STRIPE_BILLING_PORTAL_RETURN_URL", settings.portalReturnUrl],
    ] as const) {
        if (!value) add("warn", name, "is not set (the web app sends its own; other callers need it)");
        else if (live && (!value.startsWith("https://") || /\/\/(localhost|127\.0\.0\.1)/.test(value))) add("warn", name, "is not a public https address");
        else add("ok", name, "is set");
    }

    if (live) {
        const granted = [...resolved.testAccessSubscriptionIds];
        add("ok", "test access grants", granted.length === 0 ? "none: no Test-mode subscription keeps access" : `keep access until their stored period end: ${granted.join(", ")}`);
    }

    return findings;
}
