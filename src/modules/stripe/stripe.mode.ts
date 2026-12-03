import type { FastifyInstance } from "fastify";

import { settingValue } from "../../config/setting-value";

/**
 * Test mode and Live mode, kept apart in one place.
 *
 * A server runs in exactly one Stripe mode. In LIVE mode only subscriptions Stripe reported as live (`livemode: true`)
 * grant Pro: a Test-mode subscription was never paid for. The one exception is explicit: subscription ids listed in
 * STRIPE_TEST_ACCESS_SUBSCRIPTION_IDS keep access until their stored period end (a "test grant"), so a person who already
 * has access can be allowed to keep it deliberately instead of by accident.
 *
 * Nothing here concerns Apple, Google, Shopify or workspace access, which never pass through these functions.
 */

export type StripeMode = "live" | "test";

export type StripeSettings = Readonly<{
    mode: StripeMode;
    /** Test-mode subscriptions that keep access in live mode until their stored period end. */
    testAccessSubscriptionIds: ReadonlySet<string>;
    /** Set when the secret key cannot be used in this mode. Checkout, portal and webhook then answer 503. */
    keyProblem: string | null;
    /** For the start-up log. Variable names and modes only, never a value. */
    problems: readonly string[];
}>;

export type StripeSettingsSource = {
    nodeEnv: string;
    mode?: string | undefined;
    secretKey?: string | undefined;
    testAccessSubscriptionIds?: string | undefined;
};

/** The mode a secret (or restricted) key belongs to, from its prefix. null when it is not recognisably one. */
export function keyModeOf(secretKey: string | undefined): StripeMode | null {
    if (!secretKey) return null;
    if (/^(sk|rk)_live_/.test(secretKey)) return "live";
    if (/^(sk|rk)_test_/.test(secretKey)) return "test";
    return null;
}

/** Said when a production server is deliberately run in Test mode: worth logging, but not a broken setting. */
export const TEST_MODE_ON_PRODUCTION = "STRIPE_MODE is test on a production server: Test-mode subscriptions grant Pro";

export function resolveStripeSettings(source: StripeSettingsSource): StripeSettings {
    const problems: string[] = [];
    const fallback: StripeMode = source.nodeEnv === "production" ? "live" : "test";
    const wanted = source.mode?.trim().toLowerCase();
    let mode: StripeMode = fallback;
    if (wanted === "live" || wanted === "test") mode = wanted;
    else if (wanted) problems.push(`STRIPE_MODE must be "live" or "test", so "${fallback}" is used`);

    let keyProblem: string | null = null;
    if (source.secretKey) {
        const keyMode = keyModeOf(source.secretKey);
        if (keyMode === null) keyProblem = "STRIPE_SECRET_KEY is not a recognised Stripe secret key";
        else if (keyMode !== mode) keyProblem = `STRIPE_SECRET_KEY is a ${keyMode}-mode key but the server is in ${mode} mode (STRIPE_MODE)`;
    }
    if (keyProblem) problems.push(keyProblem);

    const listed = (source.testAccessSubscriptionIds ?? "")
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean);
    const ids = listed.filter((entry) => /^sub_[A-Za-z0-9_]+$/.test(entry));
    if (ids.length !== listed.length) {
        problems.push("STRIPE_TEST_ACCESS_SUBSCRIPTION_IDS has an entry that is not a subscription id (sub_...), which is ignored");
    }
    if (mode === "test" && source.nodeEnv === "production") {
        problems.push(TEST_MODE_ON_PRODUCTION);
    }

    return Object.freeze({ mode, testAccessSubscriptionIds: new Set(ids), keyProblem, problems: Object.freeze(problems) });
}

/**
 * Read from the process environment (the same variables config/env.ts declares). Deliberately not through that module: it
 * validates the whole server configuration when first imported, and the access rules must stay importable on their own.
 */
export function readStripeSettingsSource(source: Record<string, string | undefined> = process.env): StripeSettingsSource {
    const value = (name: string) => settingValue(source[name] ?? "") || undefined;
    return {
        nodeEnv: source.NODE_ENV?.trim() || "development",
        mode: value("STRIPE_MODE"),
        secretKey: value("STRIPE_SECRET_KEY"),
        testAccessSubscriptionIds: value("STRIPE_TEST_ACCESS_SUBSCRIPTION_IDS"),
    };
}

declare module "fastify" {
    interface FastifyInstance {
        /** Set by tests (or another host) to override the environment's Stripe settings. */
        stripeSettings?: StripeSettings;
    }
}

let fromEnvironment: StripeSettings | null = null;

export function defaultStripeSettings(): StripeSettings {
    return (fromEnvironment ??= resolveStripeSettings(readStripeSettingsSource()));
}

/** The one source of these settings for every route and service. */
export function stripeSettingsFor(app: Partial<Pick<FastifyInstance, "stripeSettings">>): StripeSettings {
    return app.stripeSettings ?? defaultStripeSettings();
}

/** `livemode` as Stripe reported it in the stored subscription object. null when the row does not say. */
export function subscriptionLivemode(payload: unknown): boolean | null {
    if (!payload || typeof payload !== "object") return null;
    const value = (payload as { livemode?: unknown }).livemode;
    return typeof value === "boolean" ? value : null;
}

export type StripeStanding = "normal" | "test_grant" | "excluded";

/**
 * What a stored subscription is worth on this server, apart from its status and dates (which the entitlement service
 * judges). In live mode a row that does not say it is live counts as not live.
 */
export function stripeStanding(
    settings: StripeSettings,
    row: { stripeSubscriptionId: string; currentPeriodEnd: Date | null; payloadJson: unknown }
): StripeStanding {
    if (settings.mode === "test") return "normal";
    if (subscriptionLivemode(row.payloadJson) === true) return "normal";
    // A test grant always ends: without a period end it would be access for ever.
    if (settings.testAccessSubscriptionIds.has(row.stripeSubscriptionId) && row.currentPeriodEnd !== null) return "test_grant";
    return "excluded";
}

/** Whether a webhook event belongs to the mode this server runs in. */
export function eventBelongsToMode(mode: StripeMode, livemode: unknown): boolean {
    return mode === "live" ? livemode === true : livemode !== true;
}
