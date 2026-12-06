"use strict";
// Stops customer exports, key material and live secrets from entering the repository.
// It looks at tracked files and at new files git would pick up, and prints file names and rule names only,
// never the matched text. Run: node scripts/check-sensitive-files.cjs
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const FORBIDDEN_TYPE = /\.(csv|tsv|dump|sql\.gz|bak|sqlite3?|ipa|apk|aab|appx|msix|mobileprovision|p12|pfx|p8|pem|key|jks|keystore)$/i;
const ENV_FILE = /(^|\/)\.env(\.[^/]+)?$/;
const ALLOWED_PATH = [/(^|\/)fixtures\/[^/]+\.synthetic\.csv$/, /(^|\/)\.env\.example$/, /^android\/app\/debug\.keystore$/];
const SKIP_CONTENT = /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Podfile\.lock)$|\.(png|jpe?g|gif|webp|ico|ttf|otf|woff2?|mp4|mp3|pdf|xlsx?|ipa|zip)$/i;
const PLACEHOLDER = /test|fake|dummy|sample|example|placeholder|changeme|redacted|your|x{4,}|0{8,}|a{8,}/i;
const PLACEHOLDER_DOMAIN = /(^|\.)(example\.(com|org|net)|example|test|invalid|local|localhost|x\.com|y\.com|b\.co|yourdomain\.com|domain\.com)$/i;
const BULK_EMAIL_LIMIT = 25;

const SECRET_RULES = [
    { rule: "private-key", pattern: /-----BEGIN (?:RSA |EC |OPENSSH |ENCRYPTED )?PRIVATE KEY-----\s+[A-Za-z0-9+/=]{40,}/g },
    { rule: "stripe-live-secret", pattern: /\b[sr]k_live_[A-Za-z0-9]{20,}/g },
    { rule: "stripe-webhook-secret", pattern: /\bwhsec_[A-Za-z0-9]{28,}/g },
    { rule: "aws-access-key", pattern: /\bAKIA[0-9A-Z]{16}\b/g },
    // A password written into a database address that points somewhere other than this machine.
    { rule: "database-url-password", pattern: /\bpostgres(?:ql)?:\/\/[^:\s/"'`]+:([^@\s"'`$<{}]{6,})@(?!localhost|127\.0\.0\.1)/gi, value: 1 },
    { rule: "compose-literal-password", pattern: /^[ \t]*POSTGRES_PASSWORD[ \t]*:[ \t]*["']?(?!\$\{)([^\s"'#]{4,})/gm, value: 1, only: /\.ya?ml$/i },
];

/** Rule names that apply to one file. `content` is null when the file is not read. */
function classify(file, content) {
    const found = [];
    const allowed = ALLOWED_PATH.some((pattern) => pattern.test(file));
    if (!allowed && (FORBIDDEN_TYPE.test(file) || ENV_FILE.test(file))) found.push("forbidden-type");
    if (content === null) return found;
    for (const { rule, pattern, value, only } of SECRET_RULES) {
        if (only && !only.test(file)) continue;
        for (const match of content.matchAll(pattern)) {
            if (PLACEHOLDER.test(match[value ?? 0])) continue;
            found.push(rule);
            break;
        }
    }
    const people = new Set();
    for (const match of content.matchAll(/[A-Za-z0-9._%+-]+@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})/g)) {
        if (!PLACEHOLDER_DOMAIN.test(match[1])) people.add(match[0].toLowerCase());
    }
    if (people.size >= BULK_EMAIL_LIMIT) found.push("bulk-email-addresses");
    return found;
}

function listFiles(root) {
    const git = (...args) => execFileSync("git", ["-C", root, ...args, "-z"], { maxBuffer: 64 * 1024 * 1024 }).toString("utf8").split("\0").filter(Boolean);
    return [...new Set([...git("ls-files"), ...git("ls-files", "--others", "--exclude-standard")])];
}

function readText(file) {
    let stat;
    try { stat = fs.statSync(file); } catch { return null; }
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024) return null;
    const buffer = fs.readFileSync(file);
    return buffer.subarray(0, 4000).includes(0) ? null : buffer.toString("utf8");
}

/** @returns {{ fresh: object[], pending: object[], stale: object[] }} */
function scan(root, baseline = loadBaseline(root)) {
    const findings = [];
    for (const file of listFiles(root)) {
        if (!fs.existsSync(path.join(root, file))) continue;
        const content = SKIP_CONTENT.test(file) ? null : readText(path.join(root, file));
        for (const rule of classify(file, content)) findings.push({ path: file, rule });
    }
    const same = (a, b) => a.path === b.path && a.rule === b.rule;
    return {
        fresh: findings.filter((finding) => !baseline.some((entry) => same(entry, finding))),
        pending: baseline.filter((entry) => findings.some((finding) => same(entry, finding))),
        stale: baseline.filter((entry) => !findings.some((finding) => same(entry, finding))),
    };
}

function loadBaseline(root) {
    const file = path.join(root, "scripts", "sensitive-files.baseline.json");
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : [];
}

if (require.main === module) {
    const result = scan(path.resolve(__dirname, ".."));
    for (const entry of result.pending) console.warn(`STILL OPEN  ${entry.path}  [${entry.rule}]  ${entry.reason}`);
    for (const entry of result.stale) console.warn(`FIXED       ${entry.path}  [${entry.rule}]  remove it from scripts/sensitive-files.baseline.json`);
    for (const entry of result.fresh) console.error(`BLOCKED     ${entry.path}  [${entry.rule}]`);
    console.log(`sensitive-file check: ${result.fresh.length} new, ${result.pending.length} known and still open`);
    process.exitCode = result.fresh.length ? 1 : 0;
}

module.exports = { classify, scan };
