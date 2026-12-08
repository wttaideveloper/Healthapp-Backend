# HealthAge Backend

Fastify + Drizzle backend for HealthAge authentication, subscription entitlements, organization workspaces, Stripe billing, RevenueCat sync, and admin workflows.

The frontend should use `GET /api/v1/entitlements/me` as the single source of truth for Pro access. See [ACCESS_MODEL.md](/Users/munavvarsinan/Developer/github/wistdomtooth/healthage-backend/ACCESS_MODEL.md) for the full frontend-facing access contract.

## Stack

- Node.js 22
- Fastify
- Zod route schemas
- PostgreSQL
- Drizzle ORM / Drizzle Kit
- Stripe subscriptions for web, Windows, and standalone macOS builds
- RevenueCat sync for App Store / Play Store purchases
- SMTP email for password reset and workspace invites

## Required Environment

Create `.env` in the project root.

```bash
NODE_ENV=development
LOG_LEVEL=debug
PORT=8091
DATABASE_URL=postgresql://healthage:healthage@localhost:5432/healthage?sslmode=disable
JWT_SECRET=replace-with-at-least-32-characters

SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_USER=your-email@gmail.com
SMTP_PASS=your-gmail-app-password
EMAIL_FROM=HealthAge <noreply@healthage.com>

ADMIN_EMAILS=admin@example.com
ADMIN_BOOTSTRAP_TOKEN=optional-recovery-token

STRIPE_SECRET_KEY=sk_test_or_live_key
STRIPE_WEBHOOK_SECRET=whsec_from_stripe_webhook_endpoint
STRIPE_PRICE_ID_ANNUAL=price_id
# live | test. Unset: live when NODE_ENV=production. See STRIPE_LIVE_MIGRATION.md.
# STRIPE_MODE=live
# STRIPE_TEST_ACCESS_SUBSCRIPTION_IDS=
# Read only by `pnpm stripe:verify`:
# STRIPE_EXPECTED_ACCOUNT_ID=acct_...
# STRIPE_EXPECTED_WEBHOOK_URL=https://your-host.example.com/api/v1/stripe/webhook
# Optional temporary Stripe pricing (off by default). See docs/DYNAMIC_PRICING.md.
# PRICING_TEMPORARY_ENABLED=false
# STRIPE_PRICE_ID_ANNUAL_TEMPORARY=price_id_of_the_temporary_price
# PRICING_ANNUAL_REGULAR_AMOUNT=49
# PRICING_ANNUAL_TEMPORARY_AMOUNT=1
STRIPE_SUCCESS_URL=https://your-app.example.com/billing/success
STRIPE_CANCEL_URL=https://your-app.example.com/billing/cancel
STRIPE_BILLING_PORTAL_RETURN_URL=https://your-app.example.com/settings/billing

# RevenueCat (App Store / Play Store). See docs/SUBSCRIPTION_VERIFICATION.md.
REVENUECAT_WEBHOOK_AUTH=long-random-value-also-set-as-the-webhook-authorization-header
REVENUECAT_SECRET_API_KEY=sk_revenuecat_secret_api_key
# Optional (defaults shown):
# REVENUECAT_ENTITLEMENT_ID=pro
# REVENUECAT_ACCEPT_SANDBOX=true
```

Never put the RevenueCat secret key or the webhook value in the app.

For Gmail SMTP, `SMTP_PASS` must be a Gmail App Password, not the normal account password.

## Local Development

Install dependencies:

```bash
pnpm install
```

Start only Postgres:

```bash
docker compose up -d postgres
```

Run migrations from the host:

```bash
pnpm db:migrate
```

Start the API:

```bash
pnpm dev
```

API:

```text
http://localhost:8091
```

Swagger docs:

```text
http://localhost:8091/docs
```

Health checks:

```bash
curl http://localhost:8091/api/v1/health
curl http://localhost:8091/api/v1/health/ready
```

## Full Docker Run

Run API + Postgres fully in Docker:

```bash
pnpm docker:up
```

or:

```bash
docker compose up -d --build
```

The app container runs migrations automatically because `RUN_MIGRATIONS=true` is set in `docker-compose.yml`.

Check status and logs:

```bash
pnpm docker:ps
pnpm docker:logs
```

Stop containers:

```bash
pnpm docker:down
```

Reset the local Docker database:

```bash
docker compose down -v
docker compose up -d --build
```

Use `down -v` only for local reset because it deletes the Docker Postgres volume.

## Database Tools

Run migrations inside Docker:

```bash
pnpm docker:migrate
```

Open psql:

```bash
pnpm docker:db:shell
```

Create a local DB dump:

```bash
pnpm docker:db:dump
```

Start Drizzle Studio locally:

```bash
pnpm docker:studio
```

For EC2/public Studio access:

```bash
pnpm docker:studio:public
pnpm docker:studio:url
```

Open:

```text
https://local.drizzle.studio/?host=http://<EC2_PUBLIC_IP>:4983
```

Make sure EC2 security group allows inbound TCP `4983` from your IP.

## EC2 Deployment

On the server:

```bash
cd /path/to/healthage-backend
git pull
./scripts/deploy-ec2.sh
```

The deploy script:

- checks `.env`
- builds and starts Docker Compose
- lets the app container run migrations
- optionally configures nginx when `CONFIGURE_NGINX=true`

Nginx setup:

```bash
pnpm ec2:nginx
pnpm ec2:nginx:ssl
```

Check production health:

```bash
curl http://127.0.0.1:8091/api/v1/health/ready
curl https://ha.wisdomtooth.tech/api/v1/health/ready
```

## Access Model

There are three access sources:

- `workspace`: organization subscription access
- `individual_iap`: RevenueCat/App Store/Play Store access
- `individual_stripe`: Stripe subscription access for web, Windows, and standalone macOS

Frontend unlock rule:

- call `GET /api/v1/entitlements/me`
- unlock when `hasAccess=true`
- if `source=workspace`, hide individual purchase screens
- if `hasAccess=false` on iOS/macOS App Store, show RevenueCat/IAP purchase
- if `hasAccess=false` on web/Windows/standalone macOS, show Stripe purchase

## Important Routes

Auth:

- `POST /api/v1/auth/register`
- `POST /api/v1/auth/login`
- `GET /api/v1/auth/me`
- `POST /api/v1/auth/forgot-password`
- `POST /api/v1/auth/reset-password`

Pricing (public):

- `GET /api/v1/pricing/subscription`

Entitlements:

- `GET /api/v1/entitlements/me`
- `POST /api/v1/entitlements/revenuecat/sync`

Stripe:

- `POST /api/v1/stripe/checkout`
- `POST /api/v1/stripe/portal`
- `POST /api/v1/stripe/webhook`

Platform admin:

- `GET /api/v1/admin/users`
- `POST /api/v1/admin/users/admin`
- `POST /api/v1/admin/users/promote-admin`
- `POST /api/v1/admin/workspaces`
- `GET /api/v1/admin/workspaces`
- `GET /api/v1/admin/workspaces/:id`
- `GET /api/v1/admin/workspaces/:id/members`
- `PATCH /api/v1/admin/workspaces/:id`
- `POST /api/v1/admin/workspaces/:id/members`
- `PATCH /api/v1/admin/workspaces/:id/members/:memberId`
- `DELETE /api/v1/admin/workspaces/:id/members/:memberId`

Workspace admin:

- `GET /api/v1/workspaces/me`
- `GET /api/v1/workspaces/:id/members`
- `POST /api/v1/workspaces/:id/members`
- `PATCH /api/v1/workspaces/:id/members/:memberId`
- `DELETE /api/v1/workspaces/:id/members/:memberId`

App updates (public, no authentication):

- `GET /api/v1/app-version/:platform`

App updates (Admin Site, platform administrators only):

- `GET /api/v1/admin/app-updates` (filters: `status`, `platform`, `search`, `page`, `pageSize`)
- `GET /api/v1/admin/app-updates/options`
- `POST /api/v1/admin/app-updates` (creates a draft)
- `GET /api/v1/admin/app-updates/:id`
- `PATCH /api/v1/admin/app-updates/:id` (drafts only)
- `POST /api/v1/admin/app-updates/:id/publish`
- `POST /api/v1/admin/app-updates/:id/withdraw`
- `GET /api/v1/admin/app-updates/:id/history`

## App Update Versions

`GET /api/v1/app-version/:platform` tells an app which version is current for its platform. `platform` is one of `android`, `ios`, `windows-store`, `windows-direct`, `macos`, `web`; anything else gets the standard `400` validation error. No token is needed and the answer never depends on an account. Responses carry `Cache-Control: public, max-age=60` and the route is limited to 60 requests per minute per IP.

```json
{
  "platform": "android",
  "latestVersion": "1.0.3",
  "minimumSupportedVersion": "1.0.0",
  "updateUrl": "https://play.google.com/store/apps/details?id=com.wtt.healthAge",
  "releaseNotes": "Performance improvements and bug fixes.",
  "releasedAt": "2026-11-26T00:00:00.000Z"
}
```

Every field is always present; `null` means "not configured", and clients treat a missing version as "no update information". The server only reports these values: each app compares its own version with them and decides whether to suggest or require an update.

Configuration (all optional, read at start-up; `<PLATFORM>` is `ANDROID`, `IOS`, `WINDOWS_STORE`, `WINDOWS_DIRECT`, `MACOS` or `WEB`):

| Variable | Meaning |
| --- | --- |
| `APP_VERSION_<PLATFORM>_LATEST` | Newest version users can install now, `MAJOR.MINOR.PATCH` |
| `APP_VERSION_<PLATFORM>_MINIMUM` | Oldest supported version; requires `_LATEST` and must not be higher |
| `APP_VERSION_<PLATFORM>_RELEASE_NOTES` | Plain text, at most 1000 characters |
| `APP_VERSION_<PLATFORM>_RELEASED_AT` | ISO 8601 date-time, for example `2026-11-26T00:00:00Z` (served in UTC) |
| `HEALTHAGE_WINDOWS_DIRECT_URL` | `https` page offering the direct Windows installer (no default) |
| `HEALTHAGE_WEB_URL` | `https` address of the web app (no default) |

`updateUrl` reuses the links the customer emails use: `HEALTHAGE_ANDROID_URL`, `HEALTHAGE_IOS_URL`, `HEALTHAGE_WINDOWS_URL` (`windows-store`) and `HEALTHAGE_MACOS_URL` (the macOS desktop download page), with the defaults in `src/modules/workspace/workspace.links.ts`, plus the two variables above.

Rules:

- Only set `_LATEST` to a version that is already live in that platform's store or on its download page. Otherwise clients would be told to update to something they cannot get yet.
- A blank value counts as unset. An invalid value (not `MAJOR.MINOR.PATCH`, a `_MINIMUM` without `_LATEST` or above it, a malformed date or URL) stops the server from starting, like any other invalid variable, so check the values before deploying.
- Changes take effect after a restart, and reach clients within about 5 minutes of it (the cache lifetime).

### Announcements from the Admin Site (App Updates)

An administrator can publish an update announcement in the Admin Site (**App Updates**) without a deployment or a new app build. While an announcement is **published** for a platform, `GET /api/v1/app-version/:platform` serves it instead of the `APP_VERSION_*` configuration above; once it is **withdrawn** the configuration is served again. The shape stays the same, so apps that already ship the update check work unchanged. An announcement adds fields to the answer:

```json
{
  "platform": "android",
  "latestVersion": "1.0.4",
  "minimumSupportedVersion": "1.0.3",
  "updateUrl": "https://play.google.com/store/apps/details?id=com.wtt.healthAge",
  "releaseNotes": "Important fixes.",
  "releasedAt": "2026-12-02T10:00:00.000Z",
  "title": "HealthAge 1.0.4",
  "updateType": "mandatory",
  "announcementId": "0b7a7c0e-2a0e-4b87-8b53-0a3c3d5b9b11"
}
```

- `updateType` is `optional` (people can dismiss it; there is no minimum) or `mandatory` (anyone below `minimumSupportedVersion` is held at an "Update required" screen). Mandatory is decided by the **minimum**, never merely by the latest version. `minimumSupportedVersion` is only ever served for a mandatory update.
- `?version=1.0.2` (optional) makes the server compare that installed version too and add `updateAvailable` and `forceUpdate`. Versions are `MAJOR.MINOR.PATCH` and compared as numbers; there is no pre-release or build part, and a `build` parameter is accepted and ignored.
- The link is the one set for the asking platform. It must be `https`; the web app needs none (it reloads).
- At most one announcement can be published per platform. Publishing a draft that overlaps a published one is refused (`409 APP_UPDATE_PLATFORM_CONFLICT`, naming the one in the way): withdraw it first. If the database ever held two (a manual change), the most recently published wins.
- Published and withdrawn announcements cannot be edited. To announce again, duplicate one as a new draft. The copy has a new id, so people who dismissed the old popup see it.
- If the database cannot be read, the configuration is served: an update check never fails because of announcements.
- Everything an administrator does (create, edit, publish, withdraw) is written to the audit log (`app_update.*`).

Withdrawing takes effect on the next check of each app (within about a minute for the server's cache, then at the app's next check: when it opens, and while a required update is held every few minutes).

#### Notification mode: who sees the popup

Each announcement has a `notificationMode`, chosen in the Admin Site:

| Mode | Installed version below the latest | Installed version at or above the latest |
| --- | --- | --- |
| `update_only` (default) | "A new version is available" with **Update Now** and **Later**. Later lasts until the app is restarted. | Nothing (a mandatory update shows its one-time thank-you). |
| `announce_to_all` | "A new version is available" with **Download Update** and **Later**. Later is remembered. | "What's new" with the release notes and **Got it**. No download button. Got it is remembered. |

- The public check adds `"notificationMode": "announce_to_all"` only for that mode. An absent field means `update_only`, so every other answer is unchanged.
- The mode never changes who must update: a mandatory update still holds anyone below `minimumSupportedVersion` at "Update required", and nothing a person dismissed earlier lifts it.
- Publishing an `announce_to_all` announcement needs release notes.
- A dismissal is remembered on the device, by announcement id and by account (or the device itself when signed out). It is not stored on the server: another device, a reinstall or cleared app data shows the popup again.
- **Apps built before this option existed ignore the field.** They offer the update to older versions as before and show nothing to people already on the latest one. Web picks it up when the web app is redeployed; iOS, Android, Windows and macOS need a new build in people's hands.

**Deploying notification modes (migration `0016_app_update_notification_mode`)**: take a verified backup; deploy this backend first (the migration adds one column with a default, and existing announcements become `update_only`), then the Admin Site (an older backend rejects the new field), then the app builds. Rollback SQL is in the migration file.

**Deploying this feature (migration `0014_app_update_announcements`)** — nothing is run for you:

1. Take a verified backup of the production database first.
2. The migration is additive (one new table, no existing data touched). It runs with `pnpm db:migrate`, which the container entrypoint runs on start (`RUN_MIGRATIONS=true`), so deploying the new code applies it.
3. Nothing is published by deploying: the table starts empty and the apps keep getting the `APP_VERSION_*` configuration until an administrator publishes something.
4. Rollback (only to remove the feature): deploy the previous code, then `BEGIN; DROP TABLE "app_update_announcements"; DELETE FROM "drizzle"."__drizzle_migrations" WHERE "created_at" = 1796342400000; COMMIT;`. The previous code never reads the table, so leaving it in place is also safe.

## Stripe Setup

Set the webhook endpoint in Stripe Dashboard:

```text
https://ha.wisdomtooth.tech/api/v1/stripe/webhook
```

Required webhook events:

- `checkout.session.completed`
- `customer.subscription.created`
- `customer.subscription.updated`
- `customer.subscription.deleted`
- `invoice.paid`
- `invoice.payment_failed`
- `charge.refunded` (without it a refund does not end access)
- `charge.dispute.created` (without it a dispute does not end access)

Use the endpoint signing secret as `STRIPE_WEBHOOK_SECRET`.

### Test mode and Live mode

`STRIPE_MODE` is `live` or `test`; unset, it is `live` when `NODE_ENV=production`. In live mode:

- a Test-mode subscription grants **no Pro access** (Apple, Google, Shopify and workspace access are unaffected). Subscription ids listed in `STRIPE_TEST_ACCESS_SUBSCRIPTION_IDS` are the one exception: they keep access until their stored period end;
- Test-mode webhook events are recorded as ignored;
- a Test secret key disables Stripe billing (`503 STRIPE_MISCONFIGURED`) instead of billing in the wrong mode.

A stored Stripe customer that does not exist for the configured key is replaced at that account's next checkout or billing-portal visit (the old id is kept in the audit log). It is never replaced while a live subscription is running under it.

Read-only checks: `pnpm stripe:verify` and `pnpm stripe:report`. The first confirms the key, the account (`STRIPE_EXPECTED_ACCOUNT_ID`), both yearly USD Prices (49.00 and 1.00), that temporary pricing is off, the webhook endpoint's address (`STRIPE_EXPECTED_WEBHOOK_URL`) and events, and the billing portal; in Live mode anything it cannot confirm is a failure. The second says what each stored customer and subscription will do, and fails when a listed test grant would not keep access. A comment after a `STRIPE_` or `PRICING_` value is ignored. Switching modes: [STRIPE_LIVE_MIGRATION.md](STRIPE_LIVE_MIGRATION.md).

After Stripe checkout, frontend should poll `GET /api/v1/entitlements/me` until it returns:

```json
{
  "hasAccess": true,
  "source": "individual_stripe"
}
```

If `stripe_customers` has rows but `stripe_subscriptions` is empty, checkout is working but webhooks are not reaching or passing signature verification.

### Stripe price

The price charged by the Stripe checkout (web, Windows and macOS) is selected by the server, never by the app, and the apps read what to display from `GET /api/v1/pricing/subscription`. It can be switched to a temporary price and back from configuration alone, without a new app build. Apple and Google in-app purchases are charged at the store's own price and are not affected. Full notes: `docs/DYNAMIC_PRICING.md` (that folder is git-ignored in this repository).

To run the temporary price:

1. Create a yearly USD recurring Price for it in the Stripe Dashboard (nothing here creates it) and set `STRIPE_PRICE_ID_ANNUAL_TEMPORARY` to its id. `PRICING_ANNUAL_TEMPORARY_AMOUNT` (default `1`) and `PRICING_ANNUAL_REGULAR_AMOUNT` (default `49`) must say what those Prices charge.
2. `pnpm pricing:verify` reads both Prices from Stripe (read-only) and reports any difference.
3. Set `PRICING_TEMPORARY_ENABLED=true` and recreate the container: `docker compose up -d app` (a plain `restart` does not re-read `.env`).
4. To go back, set `PRICING_TEMPORARY_ENABLED=false` and recreate the container again. There is no automatic end date.

Checkout refuses (`503 PRICING_MISCONFIGURED`) when the Stripe Price does not charge what is configured, so run `pnpm pricing:verify` before deploying too. People who subscribe at the temporary price keep it: their subscription renews at that price until it is changed in Stripe.

## RevenueCat Setup

The backend decides who has Pro; the app only asks. Full design, deployment and recovery plan:
[docs/SUBSCRIPTION_VERIFICATION.md](docs/SUBSCRIPTION_VERIFICATION.md).

- `POST /api/v1/revenuecat/webhook`: RevenueCat events, authenticated with `REVENUECAT_WEBHOOK_AUTH`.
- `POST /api/v1/entitlements/revenuecat/sync`: after purchase, restore, and app launch. The body is only
  `{ "action": "purchase" | "restore" | "status_check" }`; the backend verifies the **authenticated account** with
  RevenueCat and ignores any status, expiry, transaction id or user id in the request. Answers `409` when the purchase is
  linked to another account and `503` (retryable) when RevenueCat cannot be asked.

```http
POST /api/v1/entitlements/revenuecat/sync
Authorization: Bearer <token>
```

Then refresh:

```http
GET /api/v1/entitlements/me
Authorization: Bearer <token>
```

Unlock when `hasAccess=true` and `source=individual_iap`.

## Workspace Emails

Workspace creation and member addition send SMTP emails:

- platform admin creates workspace owner
- platform admin adds workspace member
- workspace owner/admin adds workspace member
- revoked member is re-added

The invite email tells users to visit the HealthAge Admin / Workspace Admin portal:

```text
https://healthage.healthexporesources.com/
```

and sign in or create an account with the invited email. Matching invited memberships are activated automatically on login/register.

The address is defined once, as `WORKSPACE_ADMIN_URL` in `src/modules/workspace/workspace.links.ts`, and is used by every invite, organization-welcome and Shopify purchase confirmation email.

## Shopify Purchase Confirmation Emails

A paid Shopify order (`orders/paid`) for a supported HealthAge product creates or tops up the customer's workspace and
sends **one** purchase confirmation email, built in `src/modules/shopify/shopify.purchase-email.ts` on the shared email
design system (`src/core/email/email-document.ts`).

| Order contains | Subject |
| --- | --- |
| Large Venue Kit only | Your HealthAge Large Venue Kit Purchase Is Confirmed! |
| Small Venue Kit only | Your HealthAge Small Venue Kit Purchase Is Confirmed! |
| Discover Your Health Age only | Thank You for Purchasing Discover Your Health Age! |
| More than one supported product | Your HealthAge Purchase Is Confirmed! (one consolidated email) |

- **First purchase:** the workspace is created, then the email carries the welcome and registration instructions.
- **Repeat purchase:** the licenses are added to the existing workspace, and the email says how many were added and the new total.
- Products that are not licensed HealthAge products never produce an email (and are not listed in one).
- Shopify's own Order Confirmation email is separate and unaffected.
- Store links and the support address come from `HEALTHAGE_*_URL` and `HEALTHAGE_SUPPORT_EMAIL` (unset means the published defaults).

### Delivery: a durable outbox on the order row

The promise to email is stored in the database (`shopify_orders.purchase_email_*`, migration `0010`), in the **same
transaction** that creates the workspace or allocates the licenses. Either both commit or neither does. The code is in
`shopify.email-outbox.ts` (queue and worker), `shopify.email-delivery.ts` (one SMTP attempt and what to make of a failure) and
`src/plugins/shopify-email-outbox.plugin.ts` (starts the worker with the server and drains it on shutdown).

```text
none -> pending -> processing -> sent
          ^            |
          +- temporary failure (exponential backoff)
                       +- anything else, or out of attempts -> abandoned
```

- After the commit the webhook answers Shopify at once and tries the first send in the background.
- A worker scans every 30 s (first scan 5 s after start-up). Temporary failures are retried after 1, 2, 4, 8, 16, 32 and 60
  minutes: **8 attempts in total**, then the email is `abandoned`.
- **Claiming is a lease** (`purchase_email_locked_until`, 5 minutes) taken with `FOR UPDATE SKIP LOCKED`, so several servers can run
  the worker safely. If a worker dies mid-send, the lease runs out and the next scan takes the email over, including after a restart.
  Every claim counts as an attempt, so a worker that keeps crashing cannot loop forever.
- A webhook replay (same `X-Shopify-Webhook-Id`) or a re-send of an already-processed order allocates nothing and queues nothing.
- Orders that existed before migration `0010` are `none` and are never emailed.
- Set `SHOPIFY_EMAIL_WORKER_ENABLED=false` to switch the worker off on a server (retries and recovery stop; the immediate send
  after a purchase still happens). It is on by default.

**What is retried, and what is not.** The rule is that an attempt is only repeated when the message *provably* did not reach the
mail server, because a repeat after an ambiguous failure can deliver a second copy. The classes come from what nodemailer really
reports (tested against real nodemailer and local fake SMTP servers in `shopify.email-delivery.test.ts`):

| What happened | Class | Result |
| --- | --- | --- |
| Connection refused, host unreachable, DNS failure, connect or greeting timeout, TLS set-up failure | `retry` | retried with backoff |
| The server answered with a temporary 4xx (greylisting, busy, even after the body: it said it did not take it) | `retry` | retried with backoff |
| The server took the whole message and the connection dropped or went silent; our own send watchdog fired | `unknown_delivery` | **abandoned, never repeated**: the server may already have it |
| The connection was cut mid-conversation (cannot tell if the message was sent) | `unknown_delivery` | **abandoned, never repeated** |
| 5xx reply, bad credentials, invalid address, protocol error, an email that cannot be built | `rejected` | abandoned |

Timeouts: nodemailer connect 15 s, greeting 15 s, DNS 10 s, silence mid-conversation 60 s, and an overall watchdog of 120 s per send
(well inside the 5-minute lease). The shared workspace-email transport is not changed; only purchase emails use these timeouts.

**Duplicates.** The mail server accepting a message is the one thing that cannot be undone, so the queue is built around it:
the result is recorded with retries if the database blips; if the database stays down after a *successful* send, the result is
remembered in memory and recorded (not re-sent) when the row is next claimed by the same server; a worker whose lease ran out does not
send; a late write from a worker that lost its lease is refused. It is **at-least-once, not exactly-once**: a duplicate remains
possible only if the server dies, or the database stays down past the lease, after the mail server accepted the message
*and* before the result was saved. That memory does not survive a restart and another server cannot see it.

**Cancelled or refunded orders.** The order's status and seat count are read in the same statement that claims the email. If the order
was cancelled or fully refunded since it was queued, or partly refunded so the "licenses added" in the email would be wrong, nothing is
sent: the row becomes `abandoned` with a note starting `Skipped:`. That is expected, logs a warning, and does not alert.

**Database timeouts.** Every database call the outbox makes has a 25 s deadline, and the worker uses its own small connection pool
(2 connections, 20 s query and statement timeouts, TCP keep-alive), separate from the API's. A hung connection fails one pass with a
logged error; the next pass starts again.

**Shutdown.** On `SIGTERM` the worker stops starting new emails, then waits up to 25 s for the one being sent, and for the immediate
sends started by webhooks, before the database closes. `docker-compose.yml` sets `stop_grace_period: 40s` for the app so Docker does not
kill the container first. An email still being sent when the wait ends stays `processing` and is recovered by lease after the restart.

### Monitoring and alerts

Alerts are **log lines with a stable `alert` field** (pino JSON), so any log pipeline can match them. Create one alert rule per key:

| `alert` value | Level | Means | Action |
| --- | --- | --- | --- |
| `shopify_purchase_email_abandoned` | error | an email will not be sent automatically (rejected, out of attempts, delivery unknown, corrupt snapshot, worker died with no attempts left); fields: `shopifyOrderId`, `failure`, `reason` | page: see below |
| `shopify_purchase_email_unrecorded` | error | an email WAS sent but the database would not record it | page: check the database; do not requeue |
| `shopify_purchase_email_attention` | error | **repeats hourly** while any email is abandoned (last 7 days), more than 30 minutes overdue, or stuck `processing`; fields: counts, `oldestAgeMinutes`, up to 10 `orderIds` | page or ticket; it is also how a stopped or wedged worker shows up |

Also worth a rule: `Shopify purchase email worker pass failed` repeating (database trouble), and no `Shopify purchase email worker started`
after a boot.

**Monitor** (run against the database):

```sql
SELECT shopify_order_id, order_number, purchase_email_status, purchase_email_attempts,
       purchase_email_next_attempt_at, purchase_email_last_error
FROM shopify_orders
WHERE purchase_email_status IN ('pending', 'processing', 'abandoned')
ORDER BY updated_at DESC;
```

What an abandoned row's `purchase_email_last_error` means:

| Starts with | Meaning | What to do |
| --- | --- | --- |
| `Permanent failure` | the server refused it (bad address, bad credentials, ...) | fix the cause (for example the address in `purchase_email_payload->>'recipientEmail'`), then requeue |
| `Gave up after 8 attempts` | the mail server was unreachable for about two hours | fix SMTP, then requeue |
| `Delivery outcome unknown` | the connection broke or timed out after the message may have been taken | **check your SMTP provider's log for that recipient first**; requeue only if it was not delivered, or the customer gets two |
| `A worker stopped while sending` | the server died repeatedly mid-send | check the SMTP provider's log as above |
| `Skipped:` | the order was cancelled or refunded; no email is owed | nothing |

**Requeue an abandoned email** (after fixing the cause):

```sql
UPDATE shopify_orders
SET purchase_email_status = 'pending', purchase_email_attempts = 0,
    purchase_email_next_attempt_at = now(), purchase_email_locked_until = NULL, purchase_email_last_error = NULL
WHERE shopify_order_id = '<shopify order id>' AND purchase_email_status = 'abandoned';
```

### Rolling back migration 0010

The migration is additive, so rolling back **the code alone is always safe** (older code ignores the new columns; emails queued meanwhile
are sent late when the new code returns). Roll back the **schema** only if you must, and in this order:

1. **Roll the application code back first, or stop it.** The new code writes the `purchase_email_*` columns on every paid order. Dropping
   them underneath it makes every paid order fail (Shopify keeps retrying, so nothing is lost, but nothing is processed).
2. **Take a backup.** Any email still `pending` or `processing` is lost by the rollback.
3. **Run this as one transaction.** The last statement matters as much as the others:

   ```sql
   BEGIN;
   DROP INDEX "idx_shopify_orders_purchase_email_open";
   ALTER TABLE "shopify_orders" DROP CONSTRAINT "shopify_orders_purchase_email_status_check";
   ALTER TABLE "shopify_orders" DROP COLUMN "purchase_email_payload", DROP COLUMN "purchase_email_last_error",
     DROP COLUMN "purchase_email_sent_at", DROP COLUMN "purchase_email_locked_until",
     DROP COLUMN "purchase_email_next_attempt_at", DROP COLUMN "purchase_email_attempts",
     DROP COLUMN "purchase_email_status";
   DELETE FROM "drizzle"."__drizzle_migrations" WHERE "created_at" = 1794268800000;
   COMMIT;
   ```

   Drizzle only compares the **newest** row of `drizzle.__drizzle_migrations` with each migration's timestamp. While 0010 is the newest
   recorded migration (its `created_at`, 1794268800000, is the largest in that table) and its row is left in place, a later deploy
   **skips** migration 0010, the columns never return, and every paid order fails.

   **Once a later migration is recorded (0011 onwards), the `DELETE` is no longer what brings the columns back.** The newest row is then a
   later one, so drizzle treats 0010 as applied whatever its own row says, and no deploy re-applies it. After such a rollback, go forward by
   running the statements of `migrations/0010_shopify_purchase_email_outbox.sql` yourself, as one transaction, **before** deploying the new
   code (for example `psql --single-transaction -f migrations/0010_shopify_purchase_email_outbox.sql`).
4. **Verify:** `SELECT column_name FROM information_schema.columns WHERE table_name = 'shopify_orders' AND column_name LIKE 'purchase_email_%';`
   returns no rows, and `SELECT 1 FROM drizzle.__drizzle_migrations WHERE created_at = 1794268800000;` returns no rows.
5. **If you forgot the `DELETE`** and the columns are already gone, while 0010 is still the newest recorded migration: run only that
   `DELETE`, then deploy again. If a later migration is recorded, run the migration file by hand instead, as described above.

To go forward again while 0010 is the newest recorded migration, deploy the new code: the container start applies the migration (below).
Otherwise run the migration file by hand first, as described in step 3.

### Deploying

- **The migration applies automatically.** `scripts/docker-entrypoint.sh` runs `pnpm db:migrate` on every container start
  (`RUN_MIGRATIONS` is `"true"` in `docker-compose.yml`), before the server starts. A failed migration stops the container, and it
  restarts in a loop; Shopify retries webhooks meanwhile. Review migration `0010` before deploying.
- **The migration must run before the new code serves traffic.** The queue write is part of the paid-order transaction, so new code on a
  database without the columns fails every paid order. If you set `RUN_MIGRATIONS=false`, apply the migration by hand first.
- **Staging safety.** The worker starts with the server. Never run a staging server against a copy of production data with real SMTP
  credentials: it would email real customers about anything queued. Point staging SMTP at a sink (for example Mailpit) or set
  `SHOPIFY_EMAIL_WORKER_ENABLED=false`.
- Several servers on one database are safe (leases), but keep their clocks in sync (NTP): leases are timed by each server's own clock.

## Stripe Subscription Confirmation Emails

A paid Stripe invoice sends **one** "Your HealthAge Pro Access Is Ready!" email to the account's registered address.

| `invoice.paid` with `billing_reason` | `email_type` |
| --- | --- |
| `subscription_create` (first purchase) | `purchase_confirmation` |
| `subscription_cycle` (renewal) | `renewal_confirmation` |

Nothing else is emailed: not failed payments, checkout events, plan-change or manual invoices, or invoices that charged nothing.

The webhook writes a row to `stripe_email_outbox` (migration `0015`) in the same transaction that records the payment, inside a
savepoint, so an email problem can never fail the payment or the Pro entitlement. (Stripe, invoice, email type) is unique, so a
redelivered or repeated event never sends twice. A worker (`src/plugins/stripe-email-outbox.plugin.ts`) scans every 30 s, claims
rows with a 5-minute lease (`FOR UPDATE SKIP LOCKED`) and retries temporary failures with backoff, 8 attempts in all. A refused
SMTP login or sender is retried too, because the settings are at fault rather than the email. A dropped or silent connection after
the message was handed over is never repeated. An email for a subscription refunded, disputed or cancelled before sending is skipped.

Settings: the `SMTP_*` variables and `EMAIL_FROM`; `HEALTHAGE_SUPPORT_EMAIL` and `HEALTHAGE_*_URL` (unset means the published
defaults); `STRIPE_EMAIL_WORKER_ENABLED=false` switches sending off on a server (emails are still queued).

Alerts are log lines with a stable `alert` field:

| `alert` value | Means |
| --- | --- |
| `stripe_email_not_queued` | a paid invoice got no outbox row (no usable account email, or the insert failed); it will not be sent automatically |
| `stripe_email_smtp_configuration` | the mail server refused the login or sender: check the SMTP settings and `EMAIL_FROM` |
| `stripe_email_abandoned` | an email will not be sent automatically (`last_error` says why) |
| `stripe_email_unrecorded` | the result of a send could not be saved |
| `stripe_email_attention` | repeats hourly while any email is abandoned, overdue or stuck |

**Monitor:**

```sql
SELECT stripe_invoice_id, email_type, status, attempts, next_attempt_at, last_error
FROM stripe_email_outbox
WHERE status <> 'sent'
ORDER BY updated_at DESC;
```

**Requeue** after fixing the cause. For `Delivery outcome unknown`, check the SMTP provider's log first.

```sql
UPDATE stripe_email_outbox
SET status = 'pending', attempts = 0, next_attempt_at = now(), locked_until = NULL, last_error = NULL
WHERE stripe_invoice_id = '<stripe invoice id>' AND status = 'abandoned';
```

**Deploying:** the container start applies migration `0015` before the server serves traffic. Payments processed before the
deploy are never emailed. The Stripe webhook endpoint must be subscribed to `invoice.paid`. Rolling back the code alone is safe;
the rollback SQL for the table is in the migration's header.

## Common Troubleshooting

Postgres password error when running `pnpm db:migrate`:

- host migration uses `.env` `DATABASE_URL`
- Docker app uses internal `postgres` host
- if a previous local Postgres is on port `5432`, host migration may hit the wrong DB
- use full Docker run or publish the intended DB to host

Stripe checkout succeeds but subscribe page stays:

- check app logs for `POST /api/v1/stripe/webhook`
- check Stripe Dashboard webhook deliveries are `2xx`
- verify `STRIPE_WEBHOOK_SECRET` matches the exact endpoint
- verify test/live modes match

Workspace invite exists but `user_id` is `null`:

- that is normal until the invited email registers/logs in
- login/register auto-links the membership by email

## Verification

Run typecheck:

```bash
pnpm typecheck
```

Build:

```bash
pnpm build
```

Lint script exists, but this repo currently does not include `eslint` as a dependency.
