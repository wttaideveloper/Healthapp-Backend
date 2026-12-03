/**
 * Lets the Stripe scripts check a SECOND set of settings (for instance the Live ones) without touching the server's .env:
 *
 *   pnpm stripe:verify -- --config=.env.stripe-live
 *
 * Only STRIPE_* and PRICING_* lines of that file are used, and they override the environment of this one process. Comments
 * after a value are not part of it (see src/config/setting-value.ts). Must run before anything imports the application's
 * configuration. Values are never printed.
 */
import fs from "node:fs";

import { settingValue } from "../src/config/setting-value";

export function applyStripeConfigFile(argv: string[] = process.argv.slice(2)): string | null {
    const option = argv.find((value) => value.startsWith("--config="));
    if (!option) return null;
    const file = option.slice("--config=".length);
    const overrides: Record<string, string> = {};
    for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
        const match = /^\s*(?:export\s+)?((?:STRIPE|PRICING)_[A-Z0-9_]+)\s*=(.*)$/.exec(line);
        if (!match) continue;
        overrides[match[1]!] = settingValue(match[2]!);
    }
    // A setting the file does not mention must not be inherited from the running server's (other mode) configuration.
    for (const name of Object.keys(process.env)) {
        if (/^(STRIPE|PRICING)_/.test(name)) delete process.env[name];
    }
    Object.assign(process.env, overrides);
    return file;
}
