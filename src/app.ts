import fastifySwagger from "@fastify/swagger";
import fastifySwaggerUi from "@fastify/swagger-ui";
import fastifyCors from "@fastify/cors";
import fastifyHelmet from "@fastify/helmet";
import fastifyRateLimit from "@fastify/rate-limit";
import fastifyRawBody from "fastify-raw-body";
import Fastify, { FastifyInstance } from "fastify";
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "fastify-type-provider-zod";

import { env } from "@config/env";
import { errorHandlerPlugin } from "@plugins/error-handler.plugin";
import { dbLivePlugin } from "@plugins/db-live.plugin";
import { dbPlugin } from "@plugins/db.plugin";
import { authPlugin } from "@plugins/auth.plugin";
import { shopifyEmailOutboxPlugin } from "@plugins/shopify-email-outbox.plugin";
import { stripeEmailOutboxPlugin } from "@plugins/stripe-email-outbox.plugin";
import { revenueCatPlugin } from "@plugins/revenuecat.plugin";
import { healthRoutes } from "./modules/health/health.route";
import { authRoutes } from "./modules/auth/auth.route";
import { entitlementRoutes } from "./modules/entitlement/entitlement.route";
import { stripeRoutes } from "./modules/stripe/stripe.route";
import { revenueCatWebhookRoutes } from "./modules/revenuecat/revenuecat.webhook.route";
import { billingAdminRoutes } from "./modules/billing-admin/billing.route";
import { adminUserRoutes } from "./modules/admin/admin-user.route";
import { adminWorkspaceRoutes } from "./modules/admin/admin-workspace.route";
import { auditRoutes } from "./modules/audit/audit.route";
import { workspaceRoutes } from "./modules/workspace/workspace.route";
import { legalRoutes } from "./modules/legal/legal.route";
import { shopifyOrderPaidWebhookRoutes, shopifyRoutes } from "./modules/shopify/shopify.route";
import { reportSyncRoutes } from "./modules/report-sync/report-sync.route";
import { appVersionRoutes } from "./modules/app-version/app-version.route";
import { appUpdateAdminRoutes } from "./modules/app-version/app-update.admin.route";
import { pricingRoutes } from "./modules/pricing/pricing.route";

/** Swagger UI is developer tooling: off in production unless explicitly forced on. */
const isSwaggerEnabled =
    env.ENABLE_SWAGGER === "true" ||
    (env.ENABLE_SWAGGER !== "false" && env.NODE_ENV !== "production");

export async function buildApp(): Promise<FastifyInstance> {
    const app = Fastify({
        logger: {
            level: env.LOG_LEVEL,
            transport:
                env.NODE_ENV === "development"
                    ? { target: "pino-pretty" }
                    : undefined,
        },
        // The app listens on 127.0.0.1 behind nginx, which sets X-Forwarded-For.
        // Without this every request would appear to come from 127.0.0.1 and the
        // rate limiter would throttle all clients as a single bucket.
        trustProxy: env.TRUST_PROXY === "true",
    });

    /* ---------------- ZOD SETUP ---------------- */
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);

    await app.register(fastifyRawBody, {
        field: "rawBody",
        global: false,
        runFirst: true,
        encoding: false,
    });

    /* ---------------- SECURITY HEADERS ---------------- */
    await app.register(fastifyHelmet, {
        // The public /privacy and /terms pages ship an inline <style> block, so
        // inline styles must be allowed. No inline scripts exist anywhere.
        // CSP is disabled when Swagger UI is served because swagger-ui requires
        // inline scripts; Swagger is developer-only and off in production.
        contentSecurityPolicy: isSwaggerEnabled
            ? false
            : {
                  directives: {
                      defaultSrc: ["'self'"],
                      baseUri: ["'self'"],
                      scriptSrc: ["'self'"],
                      styleSrc: ["'self'", "'unsafe-inline'"],
                      imgSrc: ["'self'", "data:"],
                      fontSrc: ["'self'", "data:"],
                      connectSrc: ["'self'"],
                      objectSrc: ["'none'"],
                      frameAncestors: ["'none'"],
                      formAction: ["'self'"],
                      // Left off deliberately: deployments may still serve plain
                      // HTTP until certbot has run.
                      upgradeInsecureRequests: null,
                  },
              },
        // JSON API consumed cross-origin by the Expo web build. CORP/COEP would
        // add no protection here and risk breaking those reads.
        crossOriginResourcePolicy: false,
        crossOriginEmbedderPolicy: false,
    });

    /* ---------------- CORS ---------------- */
    await app.register(fastifyCors, {
        origin: true, // reflect request origin (good for localhost ports during dev)
        methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
        allowedHeaders: ["Content-Type", "Authorization", "x-bootstrap-token"],
        optionsSuccessStatus: 204,
    });

    /* ---------------- RATE LIMIT ---------------- */
    // Global ceiling. Individual auth/bootstrap routes tighten this via their
    // own `config.rateLimit`.
    await app.register(fastifyRateLimit, {
        global: true,
        max: env.RATE_LIMIT_GLOBAL_MAX,
        timeWindow: "1 minute",
        // Provider webhooks are authenticated by HMAC signature and arrive in
        // legitimate bursts; health checks are polled by Docker and the load
        // balancer. Throttling either causes outages, not protection.
        allowList: (req) => {
            const path = req.url.split("?")[0];
            return (
                path === "/api/v1/stripe/webhook" ||
                path === "/api/v1/revenuecat/webhook" ||
                path === "/api/v1/shopify/webhook" ||
                path === "/api/v1/shopify/webhooks/order-paid" ||
                path.startsWith("/api/v1/health")
            );
        },
    });

    /* ---------------- SWAGGER (non-production only) ---------------- */
    if (isSwaggerEnabled) {
        await app.register(fastifySwagger, {
            openapi: {
                info: {
                    title: "HealthAge API",
                    version: "1.0.0",
                },
            },
        });

        await app.register(fastifySwaggerUi, {
            routePrefix: "/docs",
        });
    }

    /* ---------------- PLUGINS (ORDER MATTERS) ---------------- */
    await app.register(dbPlugin);            // app.db + app.pgPool
    await app.register(dbLivePlugin);        // app.isDbLive
    await app.register(shopifyEmailOutboxPlugin); // purchase email retries + crash recovery (after db, so it closes before it)
    await app.register(stripeEmailOutboxPlugin);  // Stripe subscription confirmation emails
    await app.register(authPlugin);
    await app.register(revenueCatPlugin);    // app.revenueCat (server-side purchase verification)
    await app.register(errorHandlerPlugin);   // custom error handler

    /* ---------------- PUBLIC LEGAL PAGES ---------------- */
    await app.register(legalRoutes);

    /* ---------------- ROUTES (TYPED) ---------------- */

    const typedApp = app.withTypeProvider<ZodTypeProvider>();
    typedApp.register(healthRoutes, { prefix: '/api/v1/health' });
    // Public, no authentication: apps ask before anyone signs in.
    typedApp.register(appVersionRoutes, { prefix: "/api/v1/app-version" });
    // Public, no authentication: the price is shown before anyone signs in.
    typedApp.register(pricingRoutes, { prefix: "/api/v1/pricing" });
    typedApp.register(authRoutes, { prefix: "/api/v1/auth" });
    typedApp.register(entitlementRoutes, { prefix: "/api/v1/entitlements" });
    typedApp.register(workspaceRoutes, { prefix: "/api/v1/workspaces" });
    typedApp.register(stripeRoutes, { prefix: "/api/v1/stripe" });
    typedApp.register(revenueCatWebhookRoutes, { prefix: "/api/v1/revenuecat" });
    typedApp.register(shopifyRoutes, { prefix: "/api/v1/shopify" });
    typedApp.register(shopifyOrderPaidWebhookRoutes, { prefix: "/api/v1/shopify/webhooks" });
    typedApp.register(adminUserRoutes, { prefix: "/api/v1/admin" });
    typedApp.register(adminWorkspaceRoutes, { prefix: "/api/v1/admin" });
    typedApp.register(auditRoutes, { prefix: "/api/v1/admin" });
    typedApp.register(billingAdminRoutes, { prefix: "/api/v1/admin/billing" });
    typedApp.register(appUpdateAdminRoutes, { prefix: "/api/v1/admin/app-updates" });
    typedApp.register(reportSyncRoutes, { prefix: "/api/v1" });

    return app;
}
