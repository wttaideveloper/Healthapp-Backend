# Stripe: moving production from Test mode to Live mode

**Status: prepared for review. None of this has been run on the server.** Commands are for the production server
(`~/health-age-backend`, bash). Run one block at a time and **stop at the first error**.

## What the code does

| Situation | Behaviour |
| --- | --- |
| `STRIPE_MODE` | `live` or `test`. **Unset or unrecognised on a production server means `live`.** |
| Test-mode subscription, live mode | Grants no Pro access. Apple, Google, Shopify and workspace access are unaffected. |
| Subscription listed in `STRIPE_TEST_ACCESS_SUBSCRIPTION_IDS` | Keeps Pro until its stored period end, then stops by itself. |
| Stored customer unknown to the configured key | Replaced at that account's next checkout or billing-portal visit. Same row, old id kept in the audit log (`billing.stripe_customer_replaced`). |
| Same, but a live subscription is running under it | **Not** replaced (`503 STRIPE_CUSTOMER_NEEDS_REVIEW`): the key is probably wrong. |
| Secret key of the other mode | Checkout, portal and webhook answer `503 STRIPE_MISCONFIGURED`. The rest of the API runs. |
| Webhook event of the other mode | Recorded as ignored. |

Nothing deletes a customer or subscription record. The Stripe change adds no database migration.

## The existing Test subscriber

`sub_1Ty7XVK5rUsU41YTW7nnUsxj` keeps Pro until its stored period end, **28 July 2027**, because it is listed in
`STRIPE_TEST_ACCESS_SUBSCRIPTION_IDS`. Know what that means:

- The apps show this person as Pro, so they get **no Subscribe or Upgrade button** until then. Only the API would accept a
  purchase earlier. To let them buy sooner, remove the id, which ends their Pro at once.
- "Manage billing" opens an empty Live portal for them.
- A cancellation or refund made in Stripe Test mode no longer reaches the server. Removing the id is how to end access early.

## Before you start

- **The Stripe code must be committed and pushed.** Until it is, `git pull` on the server does not bring it.
- **Confirm the production host.** The released apps call `healthage.healthexporesources.com` (`Healthapp/eas.json`), while
  this repository's nginx scripts and README name `ha.wisdomtooth.tech`. Open the existing webhook endpoint in Stripe Test
  mode: the host whose deliveries show `200` is the one that reaches this server. Use it everywhere below.
- Do not run `scripts/deploy-ec2.sh` while you are part way through.

## 0. Look at the server (read-only)

```bash
cd ~/health-age-backend
git status --short
git log -1 --oneline
docker compose ps
docker compose exec -T postgres psql -U healthage -d healthage -c 'SELECT max(created_at) FROM drizzle.__drizzle_migrations;'
```

The app applies pending database migrations **every time it starts with new code**:

| Result | What the next start of the new code will apply |
| --- | --- |
| `1796342400000` | nothing: `0014_app_update_announcements` is already applied |
| `1796256000000` | `0014` (adds one table) |
| `1796169600000` | `0013` and `0014` |
| `1795392000000` | `0012`, `0013` and `0014` |
| anything lower | more than that: review every pending file in `migrations/` first |

Stop if `git status` shows changes you do not recognise.

## 1. Protect the running server

**1a.** If the Test secret key or webhook signing secret has ever been pasted anywhere, roll both in Stripe Test mode, put the
new values in `.env` and run `docker compose up -d app`. Do this before any `git pull`.

**1b.** Tell the new code to stay in Test mode until you switch. The code that is running now ignores this line.

```bash
cd ~/health-age-backend
sed -i '/^STRIPE_MODE=/d' .env && printf '\nSTRIPE_MODE=test\n' >> .env
grep -n '^STRIPE_MODE' .env      # exactly one line: STRIPE_MODE=test
```

## 2. Back up, and prove the backup restores

```bash
cd ~/health-age-backend
mkdir -p ~/backups && chmod 700 ~/backups
export STAMP=$(date +%Y%m%d-%H%M%S)
docker compose exec -T postgres pg_dump -U healthage -d healthage -Fc > ~/backups/healthage-$STAMP.dump \
  && cp .env ~/backups/env-$STAMP \
  && git rev-parse HEAD > ~/backups/commit-$STAMP \
  && chmod 600 ~/backups/*-$STAMP* \
  && echo "BACKUP OK: STAMP=$STAMP"
```

**Write the `STAMP` value down.** In a new SSH session it is empty until you `export STAMP=...` again.

Restore the dump into a throwaway database and compare it with production:

```bash
docker compose exec -T postgres dropdb -U healthage --if-exists healthage_restore_check
docker compose exec -T postgres createdb -U healthage healthage_restore_check \
  && docker compose exec -T postgres pg_restore -U healthage -d healthage_restore_check --no-owner --exit-on-error < ~/backups/healthage-$STAMP.dump \
  && echo "RESTORE OK"
```

```bash
COUNTS='SELECT (SELECT count(*) FROM users) AS users, (SELECT count(*) FROM stripe_customers) AS customers, (SELECT count(*) FROM stripe_subscriptions) AS subscriptions, (SELECT max(created_at) FROM drizzle.__drizzle_migrations) AS migrations;'
for db in healthage healthage_restore_check; do echo "== $db"; docker compose exec -T postgres psql -U healthage -d $db -c "$COUNTS"; done
```

```bash
docker compose exec -T postgres dropdb -U healthage healthage_restore_check
```

The two rows must match (production may have gained a sign-up since the dump). Expect 8 customers and 1 subscription. Stop if
`RESTORE OK` did not appear. Then copy the dump off the server (run on your own computer):
`scp <user>@<server>:backups/healthage-<STAMP>.dump .`

## 3. Prepare Live mode in the Stripe Dashboard

1. Activate the account for live payments. Note its account id (`acct_...`).
2. In Live mode of **that account**, create two recurring USD Prices billed once a year: **49.00** and **1.00**. The 1.00 Price
   is checked but stays switched off.
3. Add a webhook endpoint `https://<production host>/api/v1/stripe/webhook` (no trailing slash), API version
   **2026-02-25.clover**, sending: `checkout.session.completed`, `customer.subscription.created`,
   `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.paid`, `invoice.payment_failed`,
   `charge.refunded`, `charge.dispute.created`.
4. Save the **Customer portal** settings in Live mode (this creates its default configuration).
5. Keep the Live secret key and the new endpoint's signing secret to hand. Stripe may show the secret key only once.

## 4. Get the new code and build it

```bash
cd ~/health-age-backend
git pull && git log -1 --oneline     # must be the commit with the Stripe change
docker compose build app             # builds only: the running container keeps serving
```

**4b, optional: release the code now and switch later.** Pending migrations run at this point.

```bash
docker compose up -d app
docker compose logs app --since 5m | grep -E 'Stripe mode|Stripe configuration problem'
```

Expect `stripeMode` `test` and one problem only: `STRIPE_MODE is test on a production server`. Test subscriptions work as
before. Two things do change: a stored customer Stripe no longer knows is replaced, and Stripe errors reach the apps as
`503 BILLING_PROVIDER_ERROR`.

## 5. Write the Live settings to a separate file

```bash
cd ~/health-age-backend
(umask 077; touch .env.stripe-live) && nano .env.stripe-live
```

Contents, with the `...` values filled in:

```env
STRIPE_MODE=live
STRIPE_SECRET_KEY=sk_live_...
STRIPE_WEBHOOK_SECRET=whsec_...
STRIPE_EXPECTED_ACCOUNT_ID=acct_...
STRIPE_EXPECTED_WEBHOOK_URL=https://healthage.healthexporesources.com/api/v1/stripe/webhook
STRIPE_PRICE_ID_ANNUAL=price_...
STRIPE_PRICE_ID_ANNUAL_TEMPORARY=price_...
PRICING_TEMPORARY_ENABLED=false
STRIPE_TEST_ACCESS_SUBSCRIPTION_IDS=sub_1Ty7XVK5rUsU41YTW7nnUsxj
STRIPE_SUCCESS_URL=https://...
STRIPE_CANCEL_URL=https://...
STRIPE_BILLING_PORTAL_RETURN_URL=https://...
```

| Setting | Value |
| --- | --- |
| `STRIPE_SECRET_KEY` | the Live secret key |
| `STRIPE_WEBHOOK_SECRET` | the signing secret of the **Live** endpoint |
| `STRIPE_EXPECTED_ACCOUNT_ID` | the account id from step 3.1, copied from the Dashboard |
| `STRIPE_EXPECTED_WEBHOOK_URL` | the endpoint address from step 3.3; change the host if production uses another |
| `STRIPE_PRICE_ID_ANNUAL` | the Live 49.00 Price |
| `STRIPE_PRICE_ID_ANNUAL_TEMPORARY` | the Live 1.00 Price |
| the three `..._URL` return addresses | the same values `.env` has now |

At the switch, this file replaces **every** `STRIPE_` and `PRICING_` line of `.env`.

## 6. Check the file before switching

Read-only: Stripe is only asked to retrieve and list, and the database is read in a read-only transaction.

```bash
cd ~/health-age-backend
live() { docker compose run --rm --no-deps --name healthage-stripe-check -v "$PWD/.env.stripe-live:/app/.env.stripe-live:ro" app "$@"; }
live pnpm stripe:verify -- --config=.env.stripe-live
live pnpm stripe:report -- --config=.env.stripe-live
```

`stripe:verify` must end with **No failures**. That means it confirmed the account, both Prices (49.00 and 1.00 USD per year,
Live), the webhook address and its events, the billing portal, and that temporary pricing is off. Read every `WARN` line. The
webhook signing secret cannot be checked against Stripe; step 8 confirms it.

`stripe:report` must show:

- under **Listed test grants**: `sub_1Ty7XVK5rUsU41YTW7nnUsxj  KEEPS ACCESS  ends 2027-07-28...`;
- under **Customers**: 8 lines, each `not found with this key -> next checkout creates a new customer`.

**Stop** if it shows `NO ACCESS`, a different end date, or a customer that is `found`, `refused` or `unknown`.

## 7. Switch

```bash
cd ~/health-age-backend
export STAMP=...      # from step 2

# Replaces every STRIPE_ and PRICING_ line of .env with those of the given file. Nothing else in .env changes.
replace_stripe_settings() {
  local lines='^[[:space:]]*(export[[:space:]]+)?(STRIPE|PRICING)_'
  grep -qE "$lines" "$1" || { echo "STOP: no Stripe settings in $1" >&2; return 1; }
  ( umask 077; { grep -vE "$lines" .env; grep -E "$lines" "$1"; } > .env.next ) && cat .env.next > .env && rm .env.next
}
```

```bash
test -s ~/backups/env-$STAMP \
  && cp .env ~/backups/env-before-switch-$STAMP && chmod 600 ~/backups/env-before-switch-$STAMP \
  && replace_stripe_settings .env.stripe-live \
  && grep -E '^(STRIPE_MODE|PRICING_TEMPORARY_ENABLED|STRIPE_TEST_ACCESS_SUBSCRIPTION_IDS)=' .env \
  && docker compose up -d app
```

It must print `STRIPE_MODE=live`, `PRICING_TEMPORARY_ENABLED=false` and the subscription id. (A plain `restart` does not
re-read `.env`; `up -d` does.) Then, in Stripe **Test** mode, disable the old webhook endpoint. **Note the time of the switch.**

## 8. Check afterwards

```bash
docker compose ps app
docker compose logs app --since 5m | grep -E 'Stripe mode|Stripe configuration problem'
docker compose exec -T app pnpm stripe:verify
docker compose exec -T app pnpm stripe:report
curl -s https://healthage.healthexporesources.com/api/v1/pricing/subscription
```

Expect `stripeMode` `live` with `testAccessGrants` 1 and no configuration problem, **No failures**, the same report as step 6,
`displayPrice` 49 and `promotionEnabled` false. Then:

- the Admin Site (Subscriptions & Purchases, test purchases included) shows the existing subscriber with access;
- from your own account, open checkout: the Stripe page must not say test mode. **Close it without paying.** If your account
  was one of the 8, there is now one new audit entry;
- after the first real event, the Live endpoint in Stripe shows a `200` delivery. A `400` there means the signing secret is
  wrong.

Once all of this holds, `rm .env.stripe-live`.

## The 8 stored customer records

Nothing needs to be deleted or edited by hand. Each is replaced when its owner next opens checkout or the billing portal;
records of people who never return stay as they are and do no harm. Removing any of them is a separate step that needs its
own reviewed plan.

## After 28 July 2027

The listed access ends by itself. `pnpm stripe:report` then shows `NO ACCESS` for it, which is expected: remove the id from
`STRIPE_TEST_ACCESS_SUBSCRIPTION_IDS` and run `docker compose up -d app`.

---

## Rollback

### Decide first

1. **Has a real payment been taken?** Look at Payments in Stripe Live mode. If yes, **do not return to Test mode**: the server
   would stop accepting that customer's Live webhooks. Fix the problem in Live mode instead.
2. **Expire open Live checkout pages.** One stays payable for up to 24 hours, and a payment made after a rollback charges the
   person without giving them Pro. With the Stripe CLI on your computer:
   `stripe checkout sessions list --live -d status=open`, then `stripe checkout sessions expire <cs_live_...> --live`.

Every block below needs `STAMP` and the `replace_stripe_settings` function from step 7 in the same shell.

### A. Settings rollback (preferred: keeps the new code)

This restores the Test mode and Test credentials of the step 2 backup. It first copies the customer table, because in Test mode
the new code replaces a Live customer id when its owner opens checkout or billing.

```bash
cd ~/health-age-backend
test -s ~/backups/env-$STAMP \
  && docker compose exec -T postgres psql -U healthage -d healthage -v ON_ERROR_STOP=1 -c 'CREATE TABLE stripe_customers_before_rollback AS TABLE stripe_customers;' \
  && if grep -q '^STRIPE_MODE=live' .env; then cp .env ~/backups/env-live-$STAMP && chmod 600 ~/backups/env-live-$STAMP; fi \
  && replace_stripe_settings ~/backups/env-$STAMP \
  && sed -i '/^STRIPE_MODE=/d' .env && printf '\nSTRIPE_MODE=test\n' >> .env \
  && docker compose up -d app
```

Then re-enable the Test webhook endpoint, disable the Live one, and check the log shows `stripeMode` `test`. If you rolled a
Test key after the backup, put the new value in `.env` and run `docker compose up -d app` again. If the table
`stripe_customers_before_rollback` already exists from an earlier attempt, the block stops: look at it before going on.

**Switching forward again.** Put the Live customer ids back *before* the app starts in Live mode, so that a delayed Live event
still finds its account:

```bash
docker compose stop app
docker compose exec -T postgres psql -U healthage -d healthage
```

```sql
BEGIN;
UPDATE stripe_customers AS c
SET stripe_customer_id = b.stripe_customer_id, updated_at = now()
FROM stripe_customers_before_rollback AS b
WHERE b.user_id = c.user_id AND b.stripe_customer_id <> c.stripe_customer_id;
COMMIT;
```

Type `\q`, then:

```bash
replace_stripe_settings ~/backups/env-live-$STAMP && docker compose up -d app
```

Disable the Test endpoint, enable the Live one, and repeat step 8. Once that holds, remove the copy, so that a later rollback
can make a new one:
`docker compose exec -T postgres psql -U healthage -d healthage -c 'DROP TABLE stripe_customers_before_rollback;'`

### B. Code rollback (only if the new code itself is at fault)

The earlier code ignores `STRIPE_MODE` and **never replaces a customer**, so the Test ids have to be put back by hand.

```bash
cd ~/health-age-backend
git log -1 --oneline "$(cat ~/backups/commit-$STAMP)"     # confirm this is the code you want back
docker compose stop app
docker compose exec postgres psql -U healthage -d healthage
```

In that session, paste the following. The `UPDATE` count should equal the number the `SELECT` prints, less any account that
has a Live subscription. Then type `COMMIT;` (or `ROLLBACK;`):

```sql
BEGIN;
CREATE TABLE stripe_customers_before_code_rollback AS TABLE stripe_customers;
SELECT count(DISTINCT target_id) AS replaced_accounts FROM audit_logs
WHERE action = 'billing.stripe_customer_replaced' AND metadata->>'stripeMode' = 'live';
UPDATE stripe_customers AS c
SET stripe_customer_id = a.metadata->>'previousCustomerId', updated_at = now()
FROM (SELECT DISTINCT ON (target_id) target_id, metadata
      FROM audit_logs
      WHERE action = 'billing.stripe_customer_replaced' AND metadata->>'stripeMode' = 'live'
      ORDER BY target_id, created_at) AS a
WHERE a.target_id = c.user_id::text
  AND NOT EXISTS (SELECT 1 FROM stripe_subscriptions s
                  WHERE s.user_id = c.user_id AND s.payload_json->>'livemode' = 'true');
```

Accounts whose **first** customer was created in Live mode have no Test id to return to, and the earlier code cannot serve
their checkout. List them (use the time of the switch) and decide what to do with them; nothing here removes them:

```sql
SELECT c.user_id, c.stripe_customer_id, c.created_at FROM stripe_customers c
WHERE c.created_at > '<time of the switch, for example 2026-12-05 10:00+00>'
  AND NOT EXISTS (SELECT 1 FROM audit_logs a
                  WHERE a.action = 'billing.stripe_customer_replaced' AND a.target_id = c.user_id::text
                    AND a.metadata->>'stripeMode' = 'test' AND a.metadata->>'newCustomerId' = c.stripe_customer_id);
```

Type `\q`, then bring back the settings and the code:

```bash
if grep -q '^STRIPE_MODE=live' .env; then cp .env ~/backups/env-live-$STAMP && chmod 600 ~/backups/env-live-$STAMP; fi \
  && replace_stripe_settings ~/backups/env-$STAMP \
  && git checkout "$(cat ~/backups/commit-$STAMP)" \
  && docker compose up -d --build app
```

Re-enable the Test webhook endpoint and disable the Live one. Run `git checkout main` before the next `git pull`.

### C. Full database restore (last resort)

**This loses everything written since the backup:** sign-ups, reports, purchases from every provider, Live customers and
subscriptions. The backed-up data is restored into a new, empty database; the current one is renamed, not deleted.

```bash
cd ~/health-age-backend
test -s ~/backups/healthage-$STAMP.dump \
  && docker compose stop app studio \
  && docker compose exec -T postgres psql -U healthage -d postgres -v ON_ERROR_STOP=1 -c 'ALTER DATABASE healthage RENAME TO healthage_before_restore;' \
  && docker compose exec -T postgres createdb -U healthage healthage \
  && docker compose exec -T postgres pg_restore -U healthage -d healthage --no-owner --exit-on-error < ~/backups/healthage-$STAMP.dump \
  && echo "RESTORE OK"
```

**Only if `RESTORE OK` appeared**, bring back the matching settings and start the app. Include the `git checkout` line only if
you are also returning to the earlier code; if you keep the new code, it applies its pending migrations again as it starts.

```bash
replace_stripe_settings ~/backups/env-$STAMP && grep '^STRIPE_MODE=' .env
git checkout "$(cat ~/backups/commit-$STAMP)"      # only for the earlier code
docker compose up -d --build app
```

**If `RESTORE OK` did not appear** but the rename had happened, put the current database back. The first line makes sure the
renamed database exists before anything is dropped:

```bash
docker compose exec -T postgres psql -U healthage -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname = 'healthage_before_restore'" | grep -q 1 \
  && docker compose exec -T postgres dropdb -U healthage --if-exists healthage \
  && docker compose exec -T postgres psql -U healthage -d postgres -v ON_ERROR_STOP=1 -c 'ALTER DATABASE healthage_before_restore RENAME TO healthage;' \
  && docker compose up -d app
```

Keep `healthage_before_restore` until you have checked the result.
