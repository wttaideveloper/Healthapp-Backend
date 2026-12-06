import { resolve } from "node:path";

/**
 * The Shopify export the tests read.
 *
 * The checked-in file is synthetic: made-up identities, with the order numbers, products, quantities and statuses the
 * tests rely on. To check a real export, point LEGACY_SHOPIFY_EXPORT_CSV at a private copy kept outside this
 * repository. Never add a real export to the repository.
 */
export const EXPORT_CSV =
    process.env.LEGACY_SHOPIFY_EXPORT_CSV?.trim() ||
    resolve(process.cwd(), "scripts/migrations/legacy-shopify-customers/fixtures/orders-export.synthetic.csv");
