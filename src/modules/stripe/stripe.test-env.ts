// Test-only: the server-side Stripe configuration the checkout code reads from the environment.
// Import this BEFORE anything that loads @config/env.
process.env.STRIPE_PRICE_ID_ANNUAL = "price_test_annual";
