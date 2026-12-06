"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { classify, scan } = require("./check-sensitive-files.cjs");

// Samples are assembled at run time so this file never contains anything the check would flag.
const secretLike = "9fQ2mZ7pL4vR8sT1wY6nB3cD5hJ0kM2q";

test("data exports, environment files and key material are refused", () => {
    for (const file of ["orders_export_9.csv", "backups/site.dump", ".env", "server/.env.production", "certs/dist.p12", "build-1.ipa"]) {
        assert.deepEqual(classify(file, null), ["forbidden-type"], file);
    }
});

test("synthetic fixtures, the example environment file and the stock debug keystore are accepted", () => {
    for (const file of ["scripts/x/fixtures/orders-export.synthetic.csv", ".env.example", "android/app/debug.keystore", "src/index.ts"]) {
        assert.deepEqual(classify(file, null), [], file);
    }
});

test("live secrets are refused and obvious placeholders are not", () => {
    assert.deepEqual(classify("a.ts", `const key = "${"sk_" + "live_" + secretLike}";`), ["stripe-live-secret"]);
    assert.deepEqual(classify("a.ts", `const key = "${"sk_" + "live_" + "x".repeat(30)}";`), []);
    const url = (password, host) => `${"postgres"}ql://app:${password}@${host}:5432/db`;
    assert.deepEqual(classify("a.env.sample", url("Zk4!pQ9rTm", "db.internal")), ["database-url-password"]);
    assert.deepEqual(classify("a.ts", url("Zk4!pQ9rTm", "localhost")), []);
    assert.deepEqual(classify("docker-compose.yml", `  ${"POSTGRES_" + "PASSWORD"}: Zk4pQ9rTm\n`), ["compose-literal-password"]);
    assert.deepEqual(classify("docker-compose.yml", `  ${"POSTGRES_" + "PASSWORD"}: \${DB_PASSWORD}\n`), []);
});

test("a file listing many real-looking addresses is refused", () => {
    const list = (domain, count) => Array.from({ length: count }, (_, i) => `person${i}@${domain}`).join("\n");
    assert.deepEqual(classify("notes.txt", list("mailhost.org", 30)), ["bulk-email-addresses"]);
    assert.deepEqual(classify("notes.txt", list("example.com", 300)), []);
});

test("this repository holds nothing sensitive beyond the items already listed as open", () => {
    const result = scan(path.resolve(__dirname, ".."));
    assert.deepEqual(result.fresh, [], "new sensitive files: remove them, or discuss before adding to the baseline");
});
