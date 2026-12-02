# HealthAge backend premium route audit

**Scope:** Route and entitlement review before customer launch. Inspected source only; no production database, environment, provider, or deployment changes were made. Tests use isolated in-memory PGlite databases.

## Findings and disposition

| Route | Before | Disposition |
|---|---|---|
| `POST /api/v1/reports` | Authenticated and account-owned, but no server quota; accepts client timestamps | Uses server entitlement. Free users can create up to three accepted reports per UTC day; premium/workspace access is unlimited. Quota uses server-created idempotency receipts, not client dates/status claims. |
| `GET /api/v1/reports` | Returned all account history to any authenticated user | Premium users can read all history. Free users can read only reports with create receipts accepted during the current UTC day. |
| `GET /api/v1/reports/:id` | Account ownership only | Premium users can read owned reports. Free users can read only a report accepted during the current UTC day. Other history returns 403. |
| `PATCH /api/v1/reports/:id` | Account ownership/version only | Requires current server-derived premium entitlement. |
| `DELETE /api/v1/reports/:id` | Account ownership/version only | Kept available to authenticated owners so free users can delete their own data. |
| `POST /api/v1/report-groups` | Authenticated and account-owned | Kept available; groups are not listed as a separate Pro feature. |
| `GET /api/v1/report-groups` | Authenticated and account-owned | Kept available; returns groups, not report contents. |
| `GET /api/v1/report-groups/:id` | Authenticated and account-owned | Kept available; report detail remains guarded by report routes. |
| `PATCH /api/v1/report-groups/:id` | Authenticated and account-owned | Kept available. |
| `DELETE /api/v1/report-groups/:id` | Authenticated and account-owned | Kept available. |
| `PUT /api/v1/report-groups/:id/reports` | Authenticated and account-owned | Kept available; existing cross-account ownership constraints remain. |
| `DELETE /api/v1/report-groups/:id/reports/:reportId` | Authenticated and account-owned | Kept available. |
| `POST /api/v1/report-sync/mutations` | Authenticated and account-owned; batch could create up to 100 reports without quota | Applies the same free create cap atomically to every `report.create`; requires premium for any `report.update`; deletes and group mutations remain available. |
| `GET /api/v1/report-sync/changes` | Returned the entire report/group/relationship change feed to any authenticated account | Requires current premium entitlement because the feed exposes full account history. |

## Other mounted API routes reviewed

These are not premium feature routes; existing authentication, role, and provider-verification behavior is preserved.

| Prefix / routes | Existing control and finding |
|---|---|
| `/api/v1/health/`, `/api/v1/health/ready` | Public service health/readiness; no customer data or premium feature operation. |
| `/api/v1/app-version/:platform` | Public version metadata. |
| `/api/v1/auth/register`, `/forgot-password`, `/reset-password`, `/login`, `/me` | Authentication/account lifecycle. `/me` uses authentication and may include an entitlement summary; it does not grant backend feature access. |
| `/api/v1/entitlements/me`, `/api/v1/entitlements/revenuecat/sync` | Authenticated authoritative access read and RevenueCat server verification; available to free users so they can refresh/restore. |
| `/api/v1/workspaces/me`, `/:id/members` GET/POST, `/:id/members/:memberId` PATCH/DELETE | Authenticated workspace membership and existing owner/admin role checks. The entitlement service grants premium features to any active member when the workspace itself is active and paid; feature enforcement does not substitute a workspace role check for existing management routes. |
| `/api/v1/stripe/checkout`, `/portal`, `/webhook` | Checkout/portal are authenticated; webhook verifies Stripe signature. These are billing lifecycle routes, not protected Pro features. |
| `/api/v1/revenuecat/webhook` | Shared-Authorization protected provider event ingestion. |
| `/api/v1/shopify/webhook`, `/api/v1/shopify/order-paid`, `/shopify/webhooks/order-paid` | Provider-validated Shopify licensing/order flows; not individual HealthAge Pro access routes. |
| `/api/v1/admin/users/promote-admin`, `/users`, `/users/admin`, `/users/:id`, `/users/:id/permanent-delete` | Admin-role protected. |
| `/api/v1/admin/workspaces`, `/workspaces/:id`, `/workspaces/:id/members`, `/workspaces/:id/licensing`, `/workspaces/:id/shopify-orders`, and member CRUD/permanent-delete routes | Admin-role protected workspace provisioning, licensing, and membership operations. |
| `/api/v1/admin/audit-logs` | Admin-role protected. |
| `/api/v1/admin/billing/summary`, `/filters`, `/subscriptions`, `/subscriptions/export`, `/subscriptions/:provider/:id`, `/transactions`, `/transactions/export`, `/revenuecat/backfill` GET/POST, `/revenuecat/unmatched`, `/revenuecat/unmatched/:id` | Admin-role protected billing support/reporting. This admin CSV is not the customer CSV-export feature. |
| `/privacy`, `/terms` | Public legal documents. |

`src/modules/user/user.route.ts` defines `GET /:id`, which returns an entitlement summary after authentication, but this route plugin is not registered in `src/app.ts`; it is not a mounted production endpoint in this codebase.

## Existing policy reused

All premium checks use `getEntitlementState(app, authenticatedUserId)` through `requirePremiumEntitlement`; no status, expiry, provider, user ID, or limit supplied by a client is used to unlock a route. `app.authenticate` remains responsible for 401. Non-entitled authenticated users receive the existing consistent 403 `FORBIDDEN` response.

- Active Stripe, RevenueCat, and workspace access follow existing service rules.
- A canceled individual subscription remains entitled through its paid-through date. Expired, refunded, disputed, or revoked states do not unlock history or unlimited creation.
- A current active workspace grants access to active members regardless of whether their workspace role is owner, admin, or member. Existing role checks for workspace administration are unchanged.
- Free report creation is capped at three accepted receipts per account per UTC day. Idempotent retries do not consume another slot. The existing per-user transaction lock makes the quota check and writes atomic across direct and batch routes.
- Free users keep access to their current-day reports and can delete reports/manage groups. The full change feed and older report history require Pro.

## Tests and limits

`src/modules/report-sync/report-sync.authorization.test.ts` covers unauthenticated requests, free daily limits on direct and batch routes, idempotent replay, client-claimed access fields, active Stripe and RevenueCat users, cancellation through paid-through, expired/refunded/disputed/revoked states, workspace member access, account switching, protected history/update routes, free deletion/group behavior, and backdated client timestamps.

The Pro catalog also lists CSV export, printing, and report branding, which are implemented in clients and have no backend operation to guard. Local/offline assessment generation likewise cannot be stopped by a backend route. This work protects backend report storage and history access; it does not make those client-only actions tamper-proof.
