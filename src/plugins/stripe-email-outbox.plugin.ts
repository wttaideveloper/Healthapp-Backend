import fp from "fastify-plugin";
import type { FastifyInstance } from "fastify";
import { Pool } from "pg";

import { env } from "@config/env";
import { createDb } from "../db";
import {
    STRIPE_EMAIL_SHUTDOWN_GRACE_MS,
    startStripeEmailOutboxWorker,
    type StripeEmailOutboxDeps,
    type StripeEmailWorker,
    type StripeOutboxDb,
} from "../modules/stripe/stripe.email-outbox";
import { buildWorkerPoolConfig } from "./shopify-email-outbox.plugin";

export type StripeEmailOutboxPluginOptions = {
    /** Test seam: use this database instead of creating the worker's own pool. */
    db?: StripeOutboxDb;
    deps?: StripeEmailOutboxDeps;
    intervalMs?: number;
    initialDelayMs?: number;
};

/**
 * Runs the Stripe confirmation email worker for the life of the server, on its own small, strictly timed connection
 * pool. Its first pass, shortly after start-up, recovers whatever a previous process left behind.
 *
 * STRIPE_EMAIL_WORKER_ENABLED=false switches it off on a server: emails are still queued, and are sent once a server
 * with the worker on runs.
 */
async function stripeEmailOutboxCore(app: FastifyInstance, options: StripeEmailOutboxPluginOptions) {
    let worker: StripeEmailWorker | undefined;
    let pool: Pool | undefined;

    app.addHook("onReady", async () => {
        if (env.STRIPE_EMAIL_WORKER_ENABLED === "false") {
            app.log.warn("Stripe purchase email worker is disabled (STRIPE_EMAIL_WORKER_ENABLED=false): emails are queued but not sent");
            return;
        }

        let db = options.db;
        if (!db) {
            pool = new Pool({ ...buildWorkerPoolConfig(env.DATABASE_URL), application_name: "healthage-stripe-email-worker" });
            // An idle connection dying must not crash the process; the next pass opens a new one.
            pool.on("error", (err) => app.log.error({ err }, "Stripe purchase email worker pool error"));
            db = createDb(pool);
        }

        worker = startStripeEmailOutboxWorker({
            db,
            log: app.log,
            deps: options.deps,
            intervalMs: options.intervalMs,
            initialDelayMs: options.initialDelayMs,
        });
        app.log.info("Stripe purchase email worker started");
    });

    app.addHook("onClose", async () => {
        const stopped = await worker?.stop({ timeoutMs: STRIPE_EMAIL_SHUTDOWN_GRACE_MS });
        if (stopped?.timedOut) {
            app.log.warn("Shutting down while a Stripe purchase email was being sent; its lease lets the worker recover it after the restart");
        }
        if (pool) {
            let timer: NodeJS.Timeout | undefined;
            const gaveUp = new Promise<void>((resolve) => {
                timer = setTimeout(resolve, 5_000);
            });
            await Promise.race([pool.end().catch(() => undefined), gaveUp]);
            if (timer) clearTimeout(timer);
        }
    });
}

export const stripeEmailOutboxPlugin = fp<StripeEmailOutboxPluginOptions>(stripeEmailOutboxCore, {
    name: "stripe-email-outbox-plugin",
    dependencies: ["db-plugin"],
});
