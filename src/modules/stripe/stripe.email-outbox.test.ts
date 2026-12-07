/**
 * The Stripe confirmation email, end to end: signed webhooks through the real route, a real in-memory Postgres with the
 * project's migrations, and fake SMTP. No Stripe call leaves the process and no email is sent.
 */
import "./stripe.test-env";
import "../shopify/shopify.test-env";

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

import Fastify from "fastify";
import fp from "fastify-plugin";

import { stripeEmailOutboxPlugin } from "../../plugins/stripe-email-outbox.plugin";
import { createBillingHarness, signedStripeEvent, stripeSubscription, type BillingHarness } from "../revenuecat/revenuecat.test-env";
import { startFakeSmtpServer, loopbackTransport, smtpErrors, type FakeSmtpBehavior } from "../shopify/shopify.fake-smtp.test-env";
import { createCapturingLogger, createFakeSmtp, createTestClock, type FakeSmtp } from "../shopify/shopify.pglite.test-env";
import {
    STRIPE_EMAIL_LEASE_MS,
    STRIPE_EMAIL_MAX_ATTEMPTS,
    claimNextStripeEmail,
    runStripeEmailOutbox,
    type StripeEmailOutboxDeps,
} from "./stripe.email-outbox";
import { STRIPE_PURCHASE_EMAIL_SUBJECT, buildStripePurchaseEmail } from "./stripe.purchase-email";

let h: BillingHarness;

before(async () => {
    h = await createBillingHarness();
});
after(async () => {
    await h.close();
});
beforeEach(async () => {
    await h.reset();
});

type User = { id: string; email: string };

const PAID_AT = Date.UTC(2026, 10, 4, 10) / 1000;
const PERIOD_END = Date.UTC(2027, 10, 4, 10) / 1000;

const sendEvent = async (type: string, object: unknown, extra: { id?: string; livemode?: boolean } = {}) => {
    const { payload, signature } = signedStripeEvent(h.stripe.stripe, { type, object, ...extra });
    const response = await h.app.inject({
        method: "POST",
        url: "/api/v1/stripe/webhook",
        headers: { "content-type": "application/json", "stripe-signature": signature },
        payload,
    });
    assert.equal(response.statusCode, 200, response.body);
    return response;
};

/** A signed-in account that has been through checkout, with an active annual subscription at the fake Stripe. */
const customer = async (name = "Pat Morgan"): Promise<{ user: User; customerId: string }> => {
    const user = await h.createUser({ name });
    const checkout = await h.request("POST", "/api/v1/stripe/checkout", user, { successUrl: "https://app.example/ok", cancelUrl: "https://app.example/no" });
    assert.equal(checkout.statusCode, 200, checkout.body);
    const [row] = await h.database.rows<{ stripe_customer_id: string }>(`SELECT stripe_customer_id FROM stripe_customers WHERE user_id = '${user.id}'`);
    const subscription = stripeSubscription({ id: "sub_1", customerId: row!.stripe_customer_id, metadataUserId: user.id });
    Object.assign(subscription.items.data[0]!.price, { recurring: { interval: "year", interval_count: 1 } });
    h.stripe.state.subscriptions.set("sub_1", subscription);
    return { user, customerId: row!.stripe_customer_id };
};

const invoice = (overrides: Record<string, unknown> = {}) => ({
    id: "in_1",
    object: "invoice",
    billing_reason: "subscription_create",
    amount_paid: 4900,
    currency: "usd",
    status: "paid",
    created: PAID_AT,
    status_transitions: { paid_at: PAID_AT },
    parent: { subscription_details: { subscription: "sub_1" } },
    lines: { data: [{ period: { end: PERIOD_END } }] },
    ...overrides,
});

type Row = {
    user_id: string;
    recipient_email: string;
    stripe_invoice_id: string;
    stripe_subscription_id: string;
    email_type: string;
    status: string;
    attempts: number;
    sent_at: Date | null;
    last_error: string | null;
};
const outbox = () => h.database.rows<Row>(`SELECT * FROM stripe_email_outbox ORDER BY created_at, stripe_invoice_id`);

/** One test's worker: its own clock, memory and mail server. */
const worker = (smtp: FakeSmtp | { createTransport: StripeEmailOutboxDeps["createTransport"] } = createFakeSmtp()) => {
    const log = createCapturingLogger();
    const clock = createTestClock();
    const deps: StripeEmailOutboxDeps = { now: clock.now, sleep: async () => undefined, unrecordedOutcomes: new Map(), createTransport: smtp.createTransport };
    return { log, clock, deps, run: () => runStripeEmailOutbox(h.database.db, log, deps) };
};

const assertPro = async (user: User) => {
    assert.equal((await h.me(user)).hasAccess, true, "Pro is granted");
    const events = await h.billingEvents("stripe");
    assert.ok(events.length > 0 && events.every((event) => event.status === "processed"), "the payment was processed");
};

describe("a paid invoice queues and sends one confirmation", () => {
    it("first purchase: queued with the payment, sent once to the registered address, with the real details", async () => {
        const { user } = await customer();
        await sendEvent("invoice.paid", invoice());
        await assertPro(user);

        const [queued] = await outbox();
        assert.equal(queued!.status, "pending");
        assert.equal(queued!.email_type, "purchase_confirmation");
        assert.equal(queued!.user_id, user.id);
        assert.equal(queued!.recipient_email, user.email);
        assert.equal(queued!.stripe_invoice_id, "in_1");
        assert.equal(queued!.stripe_subscription_id, "sub_1");

        const smtp = createFakeSmtp();
        const w = worker(smtp);
        assert.equal((await w.run()).sent, 1);
        assert.equal((await w.run()).claimed, 0);
        assert.equal(smtp.sent.length, 1);

        const [message] = smtp.sent;
        assert.equal(message!.to, user.email);
        assert.equal(message!.subject, STRIPE_PURCHASE_EMAIL_SUBJECT);
        for (const phrase of [
            "Hi Pat Morgan,",
            "Your payment was successful, and your HealthAge Pro subscription is now active.",
            "Thank you for upgrading to HealthAge Pro.",
            "Plan: HealthAge Pro (Annual)",
            "Amount Paid: 49.00 USD",
            "Purchase Date: 4 November 2026",
            "Subscription Expires: 4 November 2027",
            "Payment Status: Successful",
            "Sign in using your registered email address.",
            "Completely close the HealthAge app.",
            "go to Profile → Refresh Access",
            "support@healthexporesources.com",
            "Best regards,\nThe HealthAge Team",
        ]) {
            assert.ok(message!.text.includes(phrase), `text says: ${phrase}`);
        }
        assert.ok(message!.html.includes("49.00 USD") && message!.html.includes("mailto:support@healthexporesources.com"));

        const [sent] = await outbox();
        assert.equal(sent!.status, "sent");
        assert.ok(sent!.sent_at);
        assert.ok(!w.log.dump().includes(user.email), "logs never carry the full address");
    });

    it("renewal: its own invoice, its own email, worded as a renewal", async () => {
        await customer();
        await sendEvent("invoice.paid", invoice());
        await sendEvent("invoice.paid", invoice({ id: "in_2", billing_reason: "subscription_cycle" }));

        const smtp = createFakeSmtp();
        assert.equal((await worker(smtp).run()).sent, 2);
        assert.deepEqual((await outbox()).map((row) => row.email_type), ["purchase_confirmation", "renewal_confirmation"]);
        assert.ok(smtp.sent.some((message) => message.text.includes("Thank you for renewing HealthAge Pro.")));
    });
});

describe("one invoice, one email", () => {
    it("the same webhook delivered twice queues once", async () => {
        await customer();
        await sendEvent("invoice.paid", invoice(), { id: "evt_same" });
        await sendEvent("invoice.paid", invoice(), { id: "evt_same" });
        assert.equal((await outbox()).length, 1);
    });

    it("the same invoice reported by another event, even after the email went out, queues nothing new", async () => {
        await customer();
        await sendEvent("invoice.paid", invoice());
        const smtp = createFakeSmtp();
        const w = worker(smtp);
        await w.run();
        await sendEvent("invoice.paid", invoice());
        await w.run();
        assert.equal(smtp.sent.length, 1);
        assert.deepEqual((await outbox()).map((row) => row.status), ["sent"]);
    });

    it("the other events of a purchase queue nothing: only the paid invoice does", async () => {
        const { user, customerId } = await customer();
        await sendEvent("checkout.session.completed", { id: "cs_1", mode: "subscription", subscription: "sub_1", client_reference_id: user.id, customer: customerId });
        await sendEvent("customer.subscription.created", { id: "sub_1" });
        await sendEvent("customer.subscription.updated", { id: "sub_1" });
        assert.equal((await outbox()).length, 0);
        await sendEvent("invoice.paid", invoice());
        assert.equal((await outbox()).length, 1);
    });
});

describe("what is never confirmed", () => {
    for (const [label, type, object] of [
        ["a failed payment", "invoice.payment_failed", invoice()],
        ["an expired checkout", "checkout.session.expired", { id: "cs_1", mode: "subscription", subscription: null }],
        ["a plan-change invoice", "invoice.paid", invoice({ billing_reason: "subscription_update" })],
        ["a manual invoice", "invoice.paid", invoice({ billing_reason: "manual" })],
        ["an invoice that charged nothing", "invoice.paid", invoice({ amount_paid: 0 })],
        ["an invoice without a subscription", "invoice.paid", invoice({ parent: null })],
    ] as const) {
        it(label, async () => {
            await customer();
            await sendEvent(type, object);
            assert.equal((await outbox()).length, 0);
        });
    }

    it("an event from the other Stripe mode", async () => {
        await customer();
        await sendEvent("invoice.paid", invoice(), { livemode: true });
        assert.equal((await outbox()).length, 0);
    });

    it("an account with no usable email: the payment is processed, and the gap is logged", async () => {
        const { user } = await customer();
        await h.database.exec(`UPDATE users SET email = '' WHERE id = '${user.id}'`);
        await sendEvent("invoice.paid", invoice());
        await assertPro(user);
        assert.equal((await outbox()).length, 0);
        assert.ok(h.logs().includes("stripe_email_not_queued"));
    });
});

describe("the email can never cost the customer their purchase", () => {
    it("queueing fails inside the database: the webhook succeeds, Pro is granted and the payment is on record", async () => {
        const { user } = await customer();
        await h.database.exec(`
            CREATE FUNCTION refuse_email() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'outbox is broken'; END $$ LANGUAGE plpgsql;
            CREATE TRIGGER refuse_email BEFORE INSERT ON stripe_email_outbox FOR EACH ROW EXECUTE FUNCTION refuse_email();
        `);
        try {
            await sendEvent("invoice.paid", invoice());
            await assertPro(user);
            assert.equal((await outbox()).length, 0);
            assert.equal((await h.database.rows(`SELECT 1 FROM billing_transactions WHERE provider = 'stripe'`)).length, 1);
            const line = h.logs().split("\n").find((entry) => entry.includes("could not be queued"))!;
            assert.ok(line.includes("stripe_email_not_queued") && line.includes("outbox is broken"));
            assert.ok(!line.includes(user.email));
        } finally {
            await h.database.exec(`DROP TRIGGER refuse_email ON stripe_email_outbox; DROP FUNCTION refuse_email();`);
        }
    });

    it("the mail server is down: payment and entitlement are untouched and the email stays queued", async () => {
        const { user } = await customer();
        await sendEvent("invoice.paid", invoice());
        const down = createFakeSmtp({ alwaysFail: smtpErrors.connectionRefused() });
        assert.equal((await worker(down).run()).retryScheduled, 1);
        await assertPro(user);
        assert.equal((await outbox())[0]!.status, "pending");
    });
});

describe("SMTP failures", () => {
    const queueOne = async () => {
        await customer();
        await sendEvent("invoice.paid", invoice());
    };

    it("temporary: retried after the backoff, not before, then delivered", async () => {
        await queueOne();
        const smtp = createFakeSmtp({ failures: [smtpErrors.temporaryReply()] });
        const w = worker(smtp);
        assert.equal((await w.run()).retryScheduled, 1);
        assert.equal((await w.run()).claimed, 0);
        w.clock.advance(60_000);
        assert.equal((await w.run()).sent, 1);
        assert.equal(smtp.sent.length, 1);
        assert.equal((await outbox())[0]!.attempts, 2);
    });

    it("permanent: abandoned at once with an alert, and never tried again", async () => {
        await queueOne();
        const smtp = createFakeSmtp({ alwaysFail: smtpErrors.permanentReply() });
        const w = worker(smtp);
        assert.equal((await w.run()).abandoned, 1);
        w.clock.advance(24 * 60 * 60_000);
        await w.run();
        assert.equal(smtp.attempts, 1);
        const [row] = await outbox();
        assert.equal(row!.status, "abandoned");
        assert.match(row!.last_error!, /^Permanent failure/);
        assert.ok(w.log.dump().includes("stripe_email_abandoned"));
    });

    it(`gives up after ${STRIPE_EMAIL_MAX_ATTEMPTS} attempts`, async () => {
        await queueOne();
        const smtp = createFakeSmtp({ alwaysFail: smtpErrors.connectionRefused() });
        const w = worker(smtp);
        for (let pass = 0; pass < STRIPE_EMAIL_MAX_ATTEMPTS + 2; pass += 1) {
            await w.run();
            w.clock.advance(60 * 60_000);
        }
        assert.equal(smtp.attempts, STRIPE_EMAIL_MAX_ATTEMPTS);
        assert.match((await outbox())[0]!.last_error!, /^Gave up after 8 attempts/);
    });

    // Real nodemailer against a local fake server, so the error shapes are the library's own.
    const againstServer = async (behavior: FakeSmtpBehavior, login = false) => {
        await queueOne();
        const server = await startFakeSmtpServer(behavior);
        const w = worker({ createTransport: () => loopbackTransport(server.port, login ? { auth: { user: "u", pass: "p" } } : {}) });
        try {
            const summary = await w.run();
            return { summary, w, server, row: (await outbox())[0]! };
        } finally {
            await server.close();
        }
    };

    for (const [label, behavior, login] of [
        ["a refused login", { auth: "535 5.7.8 bad credentials" }, true],
        ["a refused sender", { mailFrom: "553 5.7.1 sender not authorised" }, false],
    ] as const) {
        it(`${label} is a settings fault: kept for retry, with its own alert, not thrown away`, async () => {
            const { summary, w, row } = await againstServer(behavior, login);
            assert.equal(summary.retryScheduled, 1);
            assert.equal(row.status, "pending");
            assert.ok(w.log.dump().includes("stripe_email_smtp_configuration"));
        });
    }

    it("the connection drops after the message was handed over: never repeated", async () => {
        const { summary, row, server } = await againstServer({ afterData: "drop" });
        assert.equal(summary.abandoned, 1);
        assert.equal(server.received.length, 1);
        assert.match(row.last_error!, /^Delivery outcome unknown/);
    });
});

describe("crashes, races and late changes", () => {
    const queueOne = async () => {
        const account = await customer();
        await sendEvent("invoice.paid", invoice());
        return account;
    };

    it("a worker that dies mid-send is taken over when its lease runs out", async () => {
        await queueOne();
        const smtp = createFakeSmtp();
        const w = worker(smtp);
        assert.ok(await claimNextStripeEmail(h.database.db, { now: w.clock.now(), maxAttempts: STRIPE_EMAIL_MAX_ATTEMPTS }));
        assert.equal((await w.run()).claimed, 0, "the lease is respected");
        w.clock.advance(STRIPE_EMAIL_LEASE_MS + 1_000);
        assert.equal((await w.run()).sent, 1);
        assert.equal(smtp.sent.length, 1);
        assert.equal((await outbox())[0]!.attempts, 2);
    });

    it("a worker that died with no attempts left is surfaced instead of left in 'processing'", async () => {
        await queueOne();
        await h.database.exec(`UPDATE stripe_email_outbox SET status = 'processing', attempts = 8, locked_until = now() - interval '1 hour'`);
        const w = worker();
        assert.equal((await w.run()).abandoned, 1);
        assert.equal((await outbox())[0]!.status, "abandoned");
    });

    it("two workers at once send it once", async () => {
        await queueOne();
        const smtp = createFakeSmtp();
        await Promise.all([worker(smtp).run(), worker(smtp).run()]);
        assert.equal(smtp.sent.length, 1);
    });

    it("sent but the database would not record it: remembered, and recorded later without sending again", async () => {
        await queueOne();
        const smtp = createFakeSmtp();
        const w = worker(smtp);
        let broken = true;
        const flaky = {
            execute: h.database.db.execute.bind(h.database.db),
            update: ((table: never) => {
                if (broken) throw new Error("database unavailable");
                return h.database.db.update(table);
            }) as typeof h.database.db.update,
        };
        assert.equal((await runStripeEmailOutbox(flaky, w.log, w.deps)).unrecorded, 1);
        broken = false;
        w.clock.advance(STRIPE_EMAIL_LEASE_MS + 1_000);
        assert.equal((await runStripeEmailOutbox(flaky, w.log, w.deps)).sent, 1);
        assert.equal(smtp.sent.length, 1);
        assert.equal((await outbox())[0]!.status, "sent");
    });

    for (const [label, change] of [
        ["refunded", "provider_status = 'refunded'"],
        ["cancelled", "status = 'canceled'"],
    ] as const) {
        it(`a subscription ${label} before the email went out is not told Pro is active`, async () => {
            await queueOne();
            await h.database.exec(`UPDATE stripe_subscriptions SET ${change}`);
            const smtp = createFakeSmtp();
            assert.equal((await worker(smtp).run()).skipped, 1);
            assert.equal(smtp.attempts, 0);
            assert.match((await outbox())[0]!.last_error!, /^Skipped:/);
        });
    }
});

describe("the worker in the server", () => {
    it("starts with the app, sends what is queued, and stops cleanly", async () => {
        await customer();
        await sendEvent("invoice.paid", invoice());

        const lines: string[] = [];
        const app = Fastify({ logger: { level: "info", stream: { write: (line: string) => void lines.push(line) } } });
        await app.register(fp(async () => undefined, { name: "db-plugin" }));
        const smtp = createFakeSmtp();
        await app.register(stripeEmailOutboxPlugin, { db: h.database.db, deps: { createTransport: smtp.createTransport }, initialDelayMs: 10, intervalMs: 50 });
        await app.ready();
        try {
            for (let wait = 0; wait < 200 && smtp.sent.length === 0; wait += 1) await new Promise((resolve) => setTimeout(resolve, 25));
        } finally {
            await app.close();
        }
        assert.equal(smtp.sent.length, 1);
        assert.ok(lines.join("").includes("Stripe purchase email worker started"));
    });

    it("is registered by the application, after the database", () => {
        const source = fs.readFileSync(path.resolve(__dirname, "../../app.ts"), "utf8");
        const database = source.indexOf("app.register(dbPlugin)");
        assert.ok(database >= 0 && source.indexOf("app.register(stripeEmailOutboxPlugin)") > database);
    });
});

describe("the template", () => {
    const content = {
        emailType: "purchase_confirmation" as const,
        recipientEmail: "pat@example.com",
        customerName: "<b>Pat</b>",
        planName: "HealthAge Pro",
        amount: "49.00",
        currency: "USD",
        purchaseDate: "2026-11-04T10:00:00.000Z",
        expiryDate: null,
    };

    it("escapes what came from the account, uses the configured support address, and omits an unknown expiry", () => {
        const email = buildStripePurchaseEmail({ ...content, supportEmail: "help@example.org" });
        assert.ok(email.html.includes("&lt;b&gt;Pat&lt;/b&gt;") && !email.html.includes("<b>Pat</b>"));
        assert.ok(email.text.includes("help@example.org") && !email.text.includes("support@healthexporesources.com"));
        assert.ok(!email.text.includes("Subscription Expires"));
    });

    it("formats a currency without minor units", async () => {
        await customer();
        await sendEvent("invoice.paid", invoice({ amount_paid: 7000, currency: "jpy" }));
        const smtp = createFakeSmtp();
        await worker(smtp).run();
        assert.ok(smtp.sent[0]!.text.includes("Amount Paid: 7000 JPY"));
    });
});
