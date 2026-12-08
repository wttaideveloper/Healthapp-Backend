import "../shopify/shopify.test-env";

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import Fastify, { type FastifyInstance } from "fastify";
import { serializerCompiler, validatorCompiler } from "fastify-type-provider-zod";

import { env } from "@config/env";
import { authPlugin } from "@plugins/auth.plugin";
import { errorHandlerPlugin } from "@plugins/error-handler.plugin";

import { createTestDatabase, type TestDatabase } from "../shopify/shopify.pglite.test-env";
import { appUpdateAdminRoutes } from "./app-update.admin.route";
import { evaluateInstalledVersion } from "./app-update.policy";
import {
    compareVersionStrings,
    normalizePlatforms,
    normalizeUpdateUrls,
    storeUrlProblem,
    urlProblem,
    validateAnnouncement,
    type AnnouncementFields,
} from "./app-update.validation";
import { APP_VERSION_CACHE_CONTROL, appVersionRoutes } from "./app-version.route";
import { APP_VERSION_PLATFORMS } from "./app-version.schema";
import { readAppVersionSettings, resolveAppVersionPolicies } from "./app-version.service";

/* ------------------------------------------------------------------------------------------------------------- */
/* Pure rules                                                                                                     */
/* ------------------------------------------------------------------------------------------------------------- */

const fields = (overrides: Partial<AnnouncementFields> = {}): AnnouncementFields => ({
    title: "HealthAge update",
    latestVersion: "1.0.2",
    minimumSupportedVersion: null,
    platforms: ["android"],
    releaseNotes: "Bug fixes.",
    updateType: "optional",
    notificationMode: "update_only",
    updateUrls: { android: "https://play.google.com/store/apps/details?id=com.wtt.healthAge" },
    ...overrides,
});

describe("announcement validation", () => {
    it("accepts a complete optional update", () => {
        assert.deepEqual(validateAnnouncement(fields(), { forPublish: true }), {});
    });

    it("accepts only MAJOR.MINOR.PATCH versions", () => {
        for (const bad of ["", "1", "1.0", "v1.0.0", "1.0.0-beta.1", "1.0.0+5", "01.0.0", "1.0.0.1", "1.x.0", " 1.0.0", "1.0.0 "]) {
            assert.ok(validateAnnouncement(fields({ latestVersion: bad })).latestVersion, JSON.stringify(bad));
        }
        for (const good of ["0.0.1", "1.0.2", "10.20.30", "1.0.10"]) {
            assert.equal(validateAnnouncement(fields({ latestVersion: good })).latestVersion, undefined, good);
        }
    });

    it("compares versions numerically, never as text", () => {
        assert.ok(compareVersionStrings("1.0.10", "1.0.9") > 0);
        assert.ok(compareVersionStrings("1.10.0", "1.9.9") > 0);
        assert.ok(compareVersionStrings("2.0.0", "10.0.0") < 0);
        assert.equal(compareVersionStrings("1.2.3", "1.2.3"), 0);
        assert.throws(() => compareVersionStrings("1.0", "1.0.0"));
    });

    it("keeps the minimum for a mandatory update, never above the latest version", () => {
        const mandatory = (min: string | null, latest = "1.0.10") => fields({ updateType: "mandatory", minimumSupportedVersion: min, latestVersion: latest });
        assert.deepEqual(validateAnnouncement(mandatory("1.0.9"), { forPublish: true }), {});
        assert.deepEqual(validateAnnouncement(mandatory("1.0.10"), { forPublish: true }), {}, "equal to the latest is allowed");
        assert.match(validateAnnouncement(mandatory("1.0.11")).minimumSupportedVersion!, /cannot be higher/);
        assert.match(validateAnnouncement(mandatory("1.1.0", "1.0.10")).minimumSupportedVersion!, /cannot be higher/, "compared as numbers");
        assert.ok(validateAnnouncement(mandatory("1.0")).minimumSupportedVersion);
    });

    it("needs a minimum to publish a mandatory update, but not to keep a draft", () => {
        const draft = fields({ updateType: "mandatory", minimumSupportedVersion: null });
        assert.deepEqual(validateAnnouncement(draft), {});
        assert.match(validateAnnouncement(draft, { forPublish: true }).minimumSupportedVersion!, /needs a minimum/);
    });

    it("refuses a minimum on an optional update, which never blocks anyone", () => {
        assert.match(validateAnnouncement(fields({ minimumSupportedVersion: "1.0.0" })).minimumSupportedVersion!, /optional update has no minimum/);
    });

    it("needs a title, platforms and a bounded length of notes", () => {
        assert.ok(validateAnnouncement(fields({ title: "   " })).title);
        assert.ok(validateAnnouncement(fields({ title: "x".repeat(121) })).title);
        assert.ok(validateAnnouncement(fields({ platforms: [] })).platforms);
        assert.ok(validateAnnouncement(fields({ releaseNotes: "x".repeat(1001) })).releaseNotes);
        assert.equal(validateAnnouncement(fields({ releaseNotes: "x".repeat(1000) })).releaseNotes, undefined);
    });

    it("needs release notes to publish an announcement to everyone, because they are all an up-to-date person is shown", () => {
        const silent = fields({ notificationMode: "announce_to_all", releaseNotes: null });
        assert.deepEqual(validateAnnouncement(silent), {}, "a draft may still lack them");
        assert.match(validateAnnouncement(silent, { forPublish: true }).releaseNotes!, /release notes/);
        assert.deepEqual(validateAnnouncement(fields({ notificationMode: "announce_to_all" }), { forPublish: true }), {});
        assert.deepEqual(validateAnnouncement(fields({ releaseNotes: null }), { forPublish: true }), {}, "update_only still needs none");
        assert.match(
            validateAnnouncement(fields({ notificationMode: "announce_to_all", releaseNotes: "x".repeat(1001) }), { forPublish: true }).releaseNotes!,
            /too long/
        );
    });

    it("accepts only plain https links", () => {
        for (const good of [
            "https://play.google.com/store/apps/details?id=com.wtt.healthAge",
            "https://apps.apple.com/in/app/health-age/id6744716742",
            "https://healthage.healthexporesources.com/download/",
        ]) {
            assert.equal(urlProblem(good), null, good);
        }
        for (const bad of [
            "http://play.google.com/store",
            "javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "file:///etc/passwd",
            "ftp://example.com/app",
            "ms-windows-store://pdp/?productid=9P8MFP2CBVL5",
            "//example.com/app",
            "https://user:secret@example.com/app",
            "https://localhost/app",
            "https://example.com/a b",
            "https://example.com/\u0000",
            "play.google.com/store",
            "",
            "   ",
            `https://example.com/${"a".repeat(2100)}`,
        ]) {
            assert.notEqual(urlProblem(bad), null, JSON.stringify(bad.slice(0, 60)));
        }
    });

    it("sends iOS and Android people to their own store's official page, and only there", () => {
        for (const good of ["https://apps.apple.com/in/app/health-age/id6744716742", "https://itunes.apple.com/app/id6744716742"]) {
            assert.equal(storeUrlProblem("ios", good), null, good);
            assert.deepEqual(validateAnnouncement(fields({ platforms: ["ios"], updateUrls: { ios: good } }), { forPublish: true }), {}, good);
        }
        assert.equal(storeUrlProblem("android", "https://play.google.com/store/apps/details?id=com.wtt.healthAge"), null);

        const lookalikes: Array<["ios" | "android", string]> = [
            ["ios", "https://play.google.com/store/apps/details?id=com.wtt.healthAge"],
            ["android", "https://apps.apple.com/in/app/health-age/id6744716742"],
            ["ios", "https://example.com/health-age"],
            ["android", "https://example.com/health-age"],
            ["ios", "https://apps.apple.com.example.org/app/id1"],
            ["android", "https://play.google.com.example.org/store"],
            ["ios", "https://evil.apps.apple.com/app/id1"],
            ["android", "https://play.google.com:8443/store"],
            ["ios", "https://testflight.apple.com/join/abcdef"],
        ];
        for (const [platform, link] of lookalikes) {
            assert.match(storeUrlProblem(platform, link)!, /must be a (App Store|Google Play) page/, link);
            assert.ok(validateAnnouncement(fields({ platforms: [platform], updateUrls: { [platform]: link } }))[`updateUrls.${platform}`], `${platform} ${link}`);
        }
    });

    it("keeps any plain https link for the desktop channels", () => {
        for (const platform of ["windows-store", "windows-direct", "macos", "web"] as const) {
            assert.equal(storeUrlProblem(platform, "https://downloads.example.com/healthage"), null, platform);
        }
    });

    it("needs a link for every platform that needs one before publishing, except the web app", () => {
        const all = fields({ platforms: ["ios", "android", "windows-store", "windows-direct", "macos", "web"], updateUrls: {} });
        assert.deepEqual(validateAnnouncement(all), {}, "a draft may still lack links");
        const errors = validateAnnouncement(all, { forPublish: true });
        assert.deepEqual(Object.keys(errors).sort(), [
            "updateUrls.android",
            "updateUrls.ios",
            "updateUrls.macos",
            "updateUrls.windows-direct",
            "updateUrls.windows-store",
        ]);
        assert.equal(errors["updateUrls.web"], undefined);
    });

    it("rejects an unsafe link even on a draft, and says which platform it belongs to", () => {
        const errors = validateAnnouncement(fields({ updateUrls: { android: "javascript:alert(1)" } }));
        assert.match(errors["updateUrls.android"]!, /https/);
    });

    it("lists platforms in the apps' order without duplicates, and keeps links for selected platforms only", () => {
        assert.deepEqual(normalizePlatforms(["web", "android", "web", "ios"]), ["android", "ios", "web"]);
        assert.deepEqual(normalizeUpdateUrls({ android: " https://a.example.com/x ", ios: "https://b.example.com", macos: "" }, ["android", "macos"]), {
            android: "https://a.example.com/x",
        });
    });
});

describe("evaluating an installed version", () => {
    const policy = { latestVersion: "1.0.10", minimumSupportedVersion: "1.0.5" };
    const at = (version: string, p = policy) => evaluateInstalledVersion(p, version);

    it("forces an update only below the minimum, offers one below the latest, and does neither at or above it", () => {
        assert.deepEqual(at("1.0.4"), { updateAvailable: true, forceUpdate: true });
        assert.deepEqual(at("1.0.5"), { updateAvailable: true, forceUpdate: false }, "at the minimum is not forced");
        assert.deepEqual(at("1.0.9"), { updateAvailable: true, forceUpdate: false });
        assert.deepEqual(at("1.0.10"), { updateAvailable: false, forceUpdate: false });
        assert.deepEqual(at("1.0.11"), { updateAvailable: false, forceUpdate: false }, "a newer test build is up to date");
    });

    it("compares numbers, so 1.0.10 is newer than 1.0.9 and 1.10.0 newer than 1.9.0", () => {
        assert.equal(at("1.0.9", { latestVersion: "1.0.10", minimumSupportedVersion: null }).updateAvailable, true);
        assert.equal(at("1.10.0", { latestVersion: "1.9.0", minimumSupportedVersion: null }).updateAvailable, false);
    });

    it("never forces without a minimum, and fails open on anything unusable", () => {
        assert.deepEqual(at("0.0.1", { latestVersion: "1.0.0", minimumSupportedVersion: null }), { updateAvailable: true, forceUpdate: false });
        assert.deepEqual(at("1.0.0", { latestVersion: null as unknown as string, minimumSupportedVersion: null }), { updateAvailable: false, forceUpdate: false });
        assert.deepEqual(at("not-a-version"), { updateAvailable: false, forceUpdate: false });
        // A minimum above the latest could never be satisfied by updating: ignored.
        assert.deepEqual(at("1.0.0", { latestVersion: "1.0.2", minimumSupportedVersion: "1.5.0" }), { updateAvailable: true, forceUpdate: false });
    });
});

/* ------------------------------------------------------------------------------------------------------------- */
/* The admin API and the public check, against a real (in-memory) database                                       */
/* ------------------------------------------------------------------------------------------------------------- */

const UNSET = Object.fromEntries(
    Object.entries(env).filter(([key]) => !key.startsWith("APP_VERSION_") && !/^HEALTHAGE_\w+_URL$/.test(key))
) as typeof env;
const envPolicies = (overrides: Partial<typeof env> = {}) => resolveAppVersionPolicies(readAppVersionSettings({ ...UNSET, ...overrides }));

type TestUser = { id: string; email: string; role: "user" | "admin" };

let database: TestDatabase;
let app: FastifyInstance;

async function buildApp(db: TestDatabase, policies = envPolicies()): Promise<FastifyInstance> {
    const instance = Fastify({ logger: false });
    instance.setValidatorCompiler(validatorCompiler);
    instance.setSerializerCompiler(serializerCompiler);
    instance.decorate("db", db.db);
    await instance.register(authPlugin);
    await instance.register(errorHandlerPlugin);
    await instance.register(appUpdateAdminRoutes, { prefix: "/api/v1/admin/app-updates" });
    await instance.register(appVersionRoutes, { prefix: "/api/v1/app-version", policies });
    await instance.ready();
    return instance;
}

async function createUser(role: "user" | "admin" = "admin", email = `${role}-${randomUUID().slice(0, 8)}@example.com`): Promise<TestUser> {
    const [row] = await database.rows<{ id: string }>(
        `INSERT INTO users (name, email, password_hash, status, is_email_verified, role)
         VALUES ('Test', '${email}', 'not-a-real-hash', 'active', true, '${role}') RETURNING id`
    );
    return { id: row!.id, email, role };
}

const bearer = (user: TestUser) => ({
    authorization: `Bearer ${app.jwt.sign({ sub: user.id, role: user.role, email: user.email })}`,
});

const admin = (method: "GET" | "POST" | "PATCH", url: string, user: TestUser | null, body?: unknown) =>
    app.inject({
        method,
        url: `/api/v1/admin/app-updates${url}`,
        headers: { ...(user ? bearer(user) : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
    });

const check = (platform: string, query = "") => app.inject({ method: "GET", url: `/api/v1/app-version/${platform}${query}` });

const draftBody = (overrides: Record<string, unknown> = {}) => ({
    title: "HealthAge 1.0.2",
    latestVersion: "1.0.2",
    platforms: ["android"],
    releaseNotes: "Performance improvements and bug fixes.",
    updateType: "optional",
    updateUrls: { android: "https://play.google.com/store/apps/details?id=com.wtt.healthAge" },
    ...overrides,
});

async function createDraft(user: TestUser, overrides: Record<string, unknown> = {}) {
    const response = await admin("POST", "/", user, draftBody(overrides));
    assert.equal(response.statusCode, 201, response.body);
    return response.json() as Record<string, any>;
}

async function createPublished(user: TestUser, overrides: Record<string, unknown> = {}) {
    const draft = await createDraft(user, overrides);
    const response = await admin("POST", `/${draft.id}/publish`, user);
    assert.equal(response.statusCode, 200, response.body);
    return response.json() as Record<string, any>;
}

before(async () => {
    database = await createTestDatabase();
    app = await buildApp(database);
});
after(async () => {
    await app.close();
    await database.close();
});
beforeEach(async () => {
    await database.exec(`TRUNCATE TABLE app_update_announcements, audit_logs, users RESTART IDENTITY CASCADE`);
});

describe("admin authorization", () => {
    const routes: Array<[("GET" | "POST" | "PATCH"), string, unknown?]> = [
        ["GET", "/options"],
        ["GET", "/"],
        ["POST", "/", draftBody()],
        ["GET", `/${randomUUID()}`],
        ["PATCH", `/${randomUUID()}`, { title: "x" }],
        ["POST", `/${randomUUID()}/publish`],
        ["POST", `/${randomUUID()}/withdraw`],
        ["GET", `/${randomUUID()}/history`],
    ];

    it("refuses every management route without a token", async () => {
        for (const [method, url, body] of routes) {
            const response = await admin(method, url, null, body);
            assert.equal(response.statusCode, 401, `${method} ${url}`);
        }
    });

    it("refuses every management route to a signed-in person who is not a platform administrator", async () => {
        const person = await createUser("user");
        for (const [method, url, body] of routes) {
            const response = await admin(method, url, person, body);
            assert.equal(response.statusCode, 403, `${method} ${url}`);
        }
        assert.deepEqual(await database.rows(`SELECT id FROM app_update_announcements`), [], "nothing was created");
    });

    it("lets an administrator through", async () => {
        const boss = await createUser("admin");
        assert.equal((await admin("GET", "/", boss)).statusCode, 200);
        assert.equal((await admin("GET", "/options", boss)).statusCode, 200);
    });

    it("offers the platforms the apps use, with the link each is usually sent to, and says which need one", async () => {
        const boss = await createUser();
        const { platforms } = (await admin("GET", "/options", boss)).json() as { platforms: Array<{ id: string; urlRequired: boolean; defaultUpdateUrl: string | null }> };
        assert.deepEqual(platforms.map((p) => p.id), [...APP_VERSION_PLATFORMS]);
        assert.equal(platforms.find((p) => p.id === "web")!.urlRequired, false);
        assert.equal(platforms.find((p) => p.id === "android")!.urlRequired, true);
        assert.match(platforms.find((p) => p.id === "android")!.defaultUpdateUrl!, /^https:\/\/play\.google\.com\//);
    });
});

describe("drafts", () => {
    it("creates a draft with its author, and nothing is served yet", async () => {
        const boss = await createUser();
        const draft = await createDraft(boss);
        assert.equal(draft.status, "draft");
        assert.equal(draft.createdBy.email, boss.email);
        assert.equal(draft.publishedAt, null);
        assert.equal(draft.publishedBy, null);
        assert.deepEqual(draft.platforms, ["android"]);
        assert.equal((await check("android")).json().latestVersion, null, "a draft is not an announcement");
    });

    it("answers a message per field when the draft is not valid, and stores nothing", async () => {
        const boss = await createUser();
        const response = await admin(
            "POST",
            "/",
            boss,
            draftBody({ title: "", latestVersion: "1.0", updateType: "mandatory", minimumSupportedVersion: "9.9.9", updateUrls: { android: "http://insecure.example.com" } })
        );
        assert.equal(response.statusCode, 400);
        const { fields: errors } = response.json().error.details;
        assert.ok(errors.title && errors.latestVersion && errors["updateUrls.android"], JSON.stringify(errors));
        assert.deepEqual(await database.rows(`SELECT id FROM app_update_announcements`), []);
    });

    it("refuses a minimum above the latest version and an optional update with a minimum", async () => {
        const boss = await createUser();
        const above = await admin("POST", "/", boss, draftBody({ updateType: "mandatory", minimumSupportedVersion: "2.0.0" }));
        assert.equal(above.statusCode, 400);
        assert.match(above.json().error.details.fields.minimumSupportedVersion, /cannot be higher/);

        const optional = await admin("POST", "/", boss, draftBody({ minimumSupportedVersion: "1.0.0" }));
        assert.equal(optional.statusCode, 400);
        assert.ok(optional.json().error.details.fields.minimumSupportedVersion);
    });

    it("cannot be given a status, an author or a timestamp by the request", async () => {
        const boss = await createUser();
        for (const extra of [{ status: "published" }, { createdByEmail: "x@example.com" }, { publishedAt: "2026-01-01T00:00:00Z" }, { id: randomUUID() }]) {
            const response = await admin("POST", "/", boss, draftBody(extra));
            assert.equal(response.statusCode, 400, JSON.stringify(extra));
        }
        const draft = await createDraft(boss);
        assert.equal((await admin("PATCH", `/${draft.id}`, boss, { status: "published" })).statusCode, 400);
    });

    it("refuses an iOS or Android link that is not that store's official page, on a draft and when editing it", async () => {
        const boss = await createUser();
        const wrongStore = await admin("POST", "/", boss, draftBody({ updateUrls: { android: "https://apps.apple.com/app/id1" } }));
        assert.equal(wrongStore.statusCode, 400);
        assert.match(wrongStore.json().error.details.fields["updateUrls.android"], /Google Play page/);

        const elsewhere = await admin("POST", "/", boss, draftBody({ platforms: ["ios"], updateUrls: { ios: "https://example.com/health-age" } }));
        assert.equal(elsewhere.statusCode, 400);
        assert.match(elsewhere.json().error.details.fields["updateUrls.ios"], /App Store page/);

        const draft = await createDraft(boss);
        const edit = await admin("PATCH", `/${draft.id}`, boss, { updateUrls: { android: "https://example.com/health-age" } });
        assert.equal(edit.statusCode, 400);
        assert.equal((await admin("GET", `/${draft.id}`, boss)).json().updateUrls.android, draft.updateUrls.android, "the bad edit changed nothing");
    });

    it("refuses an unknown platform and unsafe links in the request", async () => {
        const boss = await createUser();
        assert.equal((await admin("POST", "/", boss, draftBody({ platforms: ["linux"] }))).statusCode, 400);
        for (const bad of ["javascript:alert(1)", "http://example.com/app", "data:text/html;base64,AAAA", "file:///c:/windows"]) {
            const response = await admin("POST", "/", boss, draftBody({ updateUrls: { android: bad } }));
            assert.equal(response.statusCode, 400, bad);
        }
    });

    it("edits a draft, keeps what was not sent, and validates the result as a whole", async () => {
        const boss = await createUser();
        const draft = await createDraft(boss);
        const edited = await admin("PATCH", `/${draft.id}`, boss, { title: "A better title", latestVersion: "1.0.3", platforms: ["android", "ios"], updateUrls: { android: draft.updateUrls.android, ios: "https://apps.apple.com/in/app/health-age/id6744716742" } });
        assert.equal(edited.statusCode, 200, edited.body);
        assert.equal(edited.json().title, "A better title");
        assert.equal(edited.json().latestVersion, "1.0.3");
        assert.deepEqual(edited.json().platforms, ["android", "ios"]);
        assert.equal(edited.json().releaseNotes, draft.releaseNotes, "untouched");
        assert.equal(edited.json().status, "draft");

        // Raising the minimum above the (unchanged) latest version is caught on the merged result.
        const bad = await admin("PATCH", `/${draft.id}`, boss, { updateType: "mandatory", minimumSupportedVersion: "5.0.0" });
        assert.equal(bad.statusCode, 400);
        assert.equal((await admin("GET", `/${draft.id}`, boss)).json().updateType, "optional", "the bad edit changed nothing");
    });

    it("drops the links of a platform that is deselected", async () => {
        const boss = await createUser();
        const draft = await createDraft(boss, { platforms: ["android", "ios"], updateUrls: { android: "https://play.google.com/store/apps/details?id=x.y", ios: "https://apps.apple.com/app/id1" } });
        const edited = await admin("PATCH", `/${draft.id}`, boss, { platforms: ["android"] });
        assert.deepEqual(Object.keys(edited.json().updateUrls), ["android"]);
    });

    it("answers 404 for an unknown announcement and 400 for a malformed id", async () => {
        const boss = await createUser();
        assert.equal((await admin("GET", `/${randomUUID()}`, boss)).statusCode, 404);
        assert.equal((await admin("PATCH", `/${randomUUID()}`, boss, { title: "x" })).statusCode, 404);
        assert.equal((await admin("POST", `/${randomUUID()}/publish`, boss)).statusCode, 404);
        assert.equal((await admin("GET", `/not-a-uuid`, boss)).statusCode, 400);
    });
});

describe("publishing", () => {
    it("publishes a complete draft, recording who and when", async () => {
        const author = await createUser("admin", "author@example.com");
        const publisher = await createUser("admin", "publisher@example.com");
        const draft = await createDraft(author);
        const response = await admin("POST", `/${draft.id}/publish`, publisher);
        assert.equal(response.statusCode, 200, response.body);
        const published = response.json();
        assert.equal(published.status, "published");
        assert.equal(published.createdBy.email, "author@example.com");
        assert.equal(published.publishedBy.email, "publisher@example.com");
        assert.ok(Date.parse(published.publishedAt) > 0);
        assert.equal(published.withdrawnAt, null);
    });

    it("refuses to publish what is incomplete, saying what is missing, and publishes nothing", async () => {
        const boss = await createUser();
        const noLink = await createDraft(boss, { platforms: ["android", "ios"], updateUrls: { android: "https://play.google.com/store/apps/details?id=x.y" } });
        const refused = await admin("POST", `/${noLink.id}/publish`, boss);
        assert.equal(refused.statusCode, 400);
        assert.ok(refused.json().error.details.fields["updateUrls.ios"]);
        assert.equal((await admin("GET", `/${noLink.id}`, boss)).json().status, "draft");

        const noMinimum = await createDraft(boss, { platforms: ["ios"], updateType: "mandatory", updateUrls: { ios: "https://apps.apple.com/app/id1" } });
        const refusedMinimum = await admin("POST", `/${noMinimum.id}/publish`, boss);
        assert.equal(refusedMinimum.statusCode, 400);
        assert.ok(refusedMinimum.json().error.details.fields.minimumSupportedVersion);
        assert.equal((await check("ios")).json().latestVersion, null);
    });

    it("lets a web update go out without a link: the web app reloads", async () => {
        const boss = await createUser();
        const published = await createPublished(boss, { platforms: ["web"], updateUrls: {} });
        assert.equal(published.status, "published");
    });

    it("can be published once only", async () => {
        const boss = await createUser();
        const published = await createPublished(boss);
        const again = await admin("POST", `/${published.id}/publish`, boss);
        assert.equal(again.statusCode, 409);
        assert.equal(again.json().error.details.code, "APP_UPDATE_NOT_DRAFT");
    });

    it("cannot edit what is published", async () => {
        const boss = await createUser();
        const published = await createPublished(boss);
        const response = await admin("PATCH", `/${published.id}`, boss, { title: "Changed after publishing" });
        assert.equal(response.statusCode, 409);
        assert.equal((await check("android")).json().title, "HealthAge 1.0.2");
    });

    it("refuses a second published announcement for the same platform, naming the one in the way", async () => {
        const boss = await createUser();
        const first = await createPublished(boss, { platforms: ["android", "ios"], updateUrls: { android: "https://play.google.com/store/apps/details?id=x.y", ios: "https://apps.apple.com/app/id1" } });
        const second = await createDraft(boss, { title: "Newer", latestVersion: "1.0.3", platforms: ["android"] });
        const response = await admin("POST", `/${second.id}/publish`, boss);
        assert.equal(response.statusCode, 409);
        const details = response.json().error.details;
        assert.equal(details.code, "APP_UPDATE_PLATFORM_CONFLICT");
        assert.deepEqual(details.conflicts, [{ id: first.id, title: first.title, latestVersion: "1.0.2", platforms: ["android"] }]);
        assert.equal((await admin("GET", `/${second.id}`, boss)).json().status, "draft");
        assert.equal((await check("android")).json().latestVersion, "1.0.2", "the first one is still the one served");
    });

    it("allows announcements for different platforms side by side", async () => {
        const boss = await createUser();
        await createPublished(boss, { title: "Android", latestVersion: "1.0.2", platforms: ["android"] });
        await createPublished(boss, { title: "iOS", latestVersion: "2.0.0", platforms: ["ios"], updateUrls: { ios: "https://apps.apple.com/app/id1" } });
        assert.equal((await check("android")).json().title, "Android");
        assert.equal((await check("ios")).json().title, "iOS");
    });

    it("lets a replacement go out once the old announcement is withdrawn", async () => {
        const boss = await createUser();
        const first = await createPublished(boss);
        const second = await createDraft(boss, { title: "Newer", latestVersion: "1.0.3" });
        assert.equal((await admin("POST", `/${second.id}/publish`, boss)).statusCode, 409);
        assert.equal((await admin("POST", `/${first.id}/withdraw`, boss)).statusCode, 200);
        assert.equal((await admin("POST", `/${second.id}/publish`, boss)).statusCode, 200);
        assert.equal((await check("android")).json().latestVersion, "1.0.3");
    });

    it("lets only one of two simultaneous publications for a platform win", async () => {
        const boss = await createUser();
        const a = await createDraft(boss, { title: "A", latestVersion: "1.0.2" });
        const b = await createDraft(boss, { title: "B", latestVersion: "1.0.3" });
        const results = await Promise.all([admin("POST", `/${a.id}/publish`, boss), admin("POST", `/${b.id}/publish`, boss)]);
        assert.deepEqual(results.map((r) => r.statusCode).sort(), [200, 409]);
        const published = await database.rows(`SELECT id FROM app_update_announcements WHERE status = 'published'`);
        assert.equal(published.length, 1);
    });
});

describe("withdrawing", () => {
    it("withdraws a published announcement, recording who and when, and the apps stop being told about it", async () => {
        const author = await createUser("admin", "author@example.com");
        const other = await createUser("admin", "other@example.com");
        const published = await createPublished(author, { updateType: "mandatory", minimumSupportedVersion: "1.0.0" });
        assert.equal((await check("android")).json().latestVersion, "1.0.2");

        const response = await admin("POST", `/${published.id}/withdraw`, other);
        assert.equal(response.statusCode, 200, response.body);
        assert.equal(response.json().status, "withdrawn");
        assert.equal(response.json().withdrawnBy.email, "other@example.com");
        assert.ok(Date.parse(response.json().withdrawnAt) > 0);
        assert.equal(response.json().publishedBy.email, "author@example.com", "the history of who published it is kept");

        const afterwards = (await check("android")).json();
        assert.equal(afterwards.latestVersion, null, "back to the configuration, which has none");
        assert.equal(afterwards.minimumSupportedVersion, null);
        assert.equal(afterwards.title, undefined);
    });

    it("withdraws only what is published, and a withdrawn announcement is never published again", async () => {
        const boss = await createUser();
        const draft = await createDraft(boss);
        const fromDraft = await admin("POST", `/${draft.id}/withdraw`, boss);
        assert.equal(fromDraft.statusCode, 409);
        assert.equal(fromDraft.json().error.details.code, "APP_UPDATE_NOT_PUBLISHED");

        const published = await createPublished(boss, { title: "Second" });
        await admin("POST", `/${published.id}/withdraw`, boss);
        assert.equal((await admin("POST", `/${published.id}/withdraw`, boss)).statusCode, 409);
        assert.equal((await admin("POST", `/${published.id}/publish`, boss)).statusCode, 409);
        assert.equal((await admin("PATCH", `/${published.id}`, boss, { title: "x" })).statusCode, 409);
    });

    it("does not touch a draft or an announcement for another platform", async () => {
        const boss = await createUser();
        const android = await createPublished(boss, { title: "Android" });
        const ios = await createPublished(boss, { title: "iOS", platforms: ["ios"], updateUrls: { ios: "https://apps.apple.com/app/id1" } });
        await admin("POST", `/${android.id}/withdraw`, boss);
        assert.equal((await check("ios")).json().title, "iOS");
        assert.equal((await admin("GET", `/${ios.id}`, boss)).json().status, "published");
    });
});

describe("the list and the history", () => {
    it("lists announcements newest first, filtered and paged", async () => {
        const boss = await createUser();
        await createDraft(boss, { title: "Alpha release", latestVersion: "1.0.1" });
        await createPublished(boss, { title: "Beta release", latestVersion: "1.0.2", platforms: ["ios"], updateUrls: { ios: "https://apps.apple.com/app/id1" } });
        const gamma = await createPublished(boss, { title: "Gamma release", latestVersion: "1.0.3", platforms: ["android"] });
        await admin("POST", `/${gamma.id}/withdraw`, boss);

        const all = (await admin("GET", "/", boss)).json();
        assert.equal(all.total, 3);
        assert.deepEqual(all.items.map((item: any) => item.title), ["Gamma release", "Beta release", "Alpha release"]);

        const published = (await admin("GET", "/?status=published", boss)).json();
        assert.deepEqual(published.items.map((item: any) => item.title), ["Beta release"]);
        assert.equal((await admin("GET", "/?status=withdrawn", boss)).json().total, 1);
        assert.deepEqual((await admin("GET", "/?platform=ios", boss)).json().items.map((item: any) => item.title), ["Beta release"]);
        assert.deepEqual((await admin("GET", "/?search=alpha", boss)).json().items.map((item: any) => item.title), ["Alpha release"]);
        assert.deepEqual((await admin("GET", "/?search=1.0.3", boss)).json().items.map((item: any) => item.title), ["Gamma release"]);
        assert.equal((await admin("GET", "/?search=100%25", boss)).json().total, 0, "% is text, not a wildcard");

        const paged = (await admin("GET", "/?pageSize=2&page=2", boss)).json();
        assert.equal(paged.total, 3);
        assert.deepEqual(paged.items.map((item: any) => item.title), ["Alpha release"]);
        assert.equal((await admin("GET", "/?pageSize=500", boss)).statusCode, 400);
        assert.equal((await admin("GET", "/?status=archived", boss)).statusCode, 400);
    });

    it("keeps who did what, in order, and records every change in the audit log", async () => {
        const author = await createUser("admin", "author@example.com");
        const publisher = await createUser("admin", "publisher@example.com");
        const draft = await createDraft(author);
        await admin("PATCH", `/${draft.id}`, author, { latestVersion: "1.0.4" });
        await admin("POST", `/${draft.id}/publish`, publisher);
        await admin("POST", `/${draft.id}/withdraw`, publisher);

        const history = (await admin("GET", `/${draft.id}/history`, author)).json().items;
        assert.deepEqual(history.map((entry: any) => [entry.action, entry.actorEmail]), [
            ["app_update.created", "author@example.com"],
            ["app_update.updated", "author@example.com"],
            ["app_update.published", "publisher@example.com"],
            ["app_update.withdrawn", "publisher@example.com"],
        ]);
        assert.deepEqual(history[1].metadata.changes, { latestVersion: { from: "1.0.2", to: "1.0.4" } });

        const rows = await database.rows<{ target_type: string; target_id: string; actor_role: string }>(`SELECT target_type, target_id, actor_role FROM audit_logs`);
        assert.equal(rows.length, 4);
        assert.ok(rows.every((row) => row.target_type === "app_update" && row.target_id === draft.id && row.actor_role === "admin"));
    });

    it("keeps a record only for changes that happened", async () => {
        const boss = await createUser();
        const draft = await createDraft(boss);
        await admin("PATCH", `/${draft.id}`, boss, { latestVersion: "not-a-version" });
        await admin("POST", `/${randomUUID()}/publish`, boss);
        await admin("POST", `/${draft.id}/withdraw`, boss);
        const history = (await admin("GET", `/${draft.id}/history`, boss)).json().items;
        assert.deepEqual(history.map((entry: any) => entry.action), ["app_update.created"]);
    });
});

describe("the public update check", () => {
    it("serves the configuration, exactly as before, while nothing is published", async () => {
        const configured = await buildApp(database, envPolicies({ APP_VERSION_ANDROID_LATEST: "1.0.3", APP_VERSION_ANDROID_MINIMUM: "1.0.0" }));
        try {
            const response = await configured.inject({ method: "GET", url: "/api/v1/app-version/android" });
            assert.equal(response.statusCode, 200);
            assert.deepEqual(Object.keys(response.json()).sort(), ["latestVersion", "minimumSupportedVersion", "platform", "releaseNotes", "releasedAt", "updateUrl"]);
            assert.equal(response.json().latestVersion, "1.0.3");
        } finally {
            await configured.close();
        }
    });

    it("serves the published announcement instead of the configuration, with the link of the asking platform", async () => {
        const boss = await createUser();
        await createPublished(boss, {
            title: "Big update",
            latestVersion: "2.0.0",
            platforms: ["android", "ios", "windows-store"],
            releaseNotes: "New things.",
            updateUrls: {
                android: "https://play.google.com/store/apps/details?id=com.wtt.healthAge",
                ios: "https://apps.apple.com/in/app/health-age/id6744716742",
                "windows-store": "https://apps.microsoft.com/detail/9P8MFP2CBVL5",
            },
        });

        for (const [platform, link] of [
            ["android", "https://play.google.com/store/apps/details?id=com.wtt.healthAge"],
            ["ios", "https://apps.apple.com/in/app/health-age/id6744716742"],
            ["windows-store", "https://apps.microsoft.com/detail/9P8MFP2CBVL5"],
        ] as const) {
            const response = await check(platform);
            assert.equal(response.statusCode, 200);
            const body = response.json();
            assert.equal(body.platform, platform);
            assert.equal(body.latestVersion, "2.0.0");
            assert.equal(body.updateUrl, link, platform);
            assert.equal(body.title, "Big update");
            assert.equal(body.updateType, "optional");
            assert.equal(body.minimumSupportedVersion, null);
            assert.equal(body.releaseNotes, "New things.");
            assert.ok(Date.parse(body.releasedAt) > 0);
            assert.match(body.announcementId, /^[0-9a-f-]{36}$/);
            assert.equal(response.headers["cache-control"], APP_VERSION_CACHE_CONTROL);
        }
        // Platforms the announcement does not target are unaffected.
        for (const platform of ["macos", "windows-direct", "web"]) {
            assert.equal((await check(platform)).json().latestVersion, null, platform);
        }
    });

    it("needs no sign-in, and exposes nothing about the administrators or the other platforms' links", async () => {
        const boss = await createUser();
        await createPublished(boss, { platforms: ["android", "ios"], updateUrls: { android: "https://play.google.com/store/apps/details?id=x.y", ios: "https://apps.apple.com/app/id1" } });
        const response = await check("android");
        assert.equal(response.statusCode, 200);
        assert.deepEqual(Object.keys(response.json()).sort(), [
            "announcementId", "latestVersion", "minimumSupportedVersion", "platform", "releaseNotes", "releasedAt", "title", "updateType", "updateUrl",
        ]);
        assert.doesNotMatch(response.body, /example\.com|apps\.apple\.com|status|createdBy|publishedBy|email/);
    });

    it("serves the minimum only for a mandatory update", async () => {
        const boss = await createUser();
        const mandatory = await createPublished(boss, { latestVersion: "1.0.10", updateType: "mandatory", minimumSupportedVersion: "1.0.5" });
        const served = (await check("android")).json();
        assert.equal(served.updateType, "mandatory");
        assert.equal(served.minimumSupportedVersion, "1.0.5");
        assert.equal(served.latestVersion, "1.0.10");

        await admin("POST", `/${mandatory.id}/withdraw`, boss);
        await createPublished(boss, { latestVersion: "1.0.10" });
        const optional = (await check("android")).json();
        assert.equal(optional.updateType, "optional");
        assert.equal(optional.minimumSupportedVersion, null, "an optional update can never be read as required");
    });

    it("compares an installed version on request: forced below the minimum only, offered below the latest", async () => {
        const boss = await createUser();
        await createPublished(boss, { latestVersion: "1.0.10", updateType: "mandatory", minimumSupportedVersion: "1.0.5" });
        const at = async (version: string) => {
            const body = (await check("android", `?version=${version}`)).json();
            return [body.updateAvailable, body.forceUpdate];
        };
        assert.deepEqual(await at("1.0.4"), [true, true]);
        assert.deepEqual(await at("1.0.5"), [true, false]);
        assert.deepEqual(await at("1.0.9"), [true, false], "1.0.9 is older than 1.0.10 (numbers, not text)");
        assert.deepEqual(await at("1.0.10"), [false, false]);
        assert.deepEqual(await at("1.1.0"), [false, false]);
    });

    it("does not compare unless asked, and refuses a version that is not MAJOR.MINOR.PATCH", async () => {
        const boss = await createUser();
        await createPublished(boss);
        const plain = (await check("android")).json();
        assert.equal(plain.updateAvailable, undefined);
        assert.equal(plain.forceUpdate, undefined);
        for (const bad of ["1.0", "1.0.0-beta", "abc", "1.0.0.0"]) {
            assert.equal((await check("android", `?version=${bad}`)).statusCode, 400, bad);
        }
        assert.equal((await check("android", "?version=1.0.0&build=42")).statusCode, 200, "a build number is accepted and ignored");
    });

    it("compares for the configuration too, when nothing is published", async () => {
        const configured = await buildApp(database, envPolicies({ APP_VERSION_IOS_LATEST: "1.2.0", APP_VERSION_IOS_MINIMUM: "1.1.0" }));
        try {
            const body = (await configured.inject({ method: "GET", url: "/api/v1/app-version/ios?version=1.0.0" })).json();
            assert.deepEqual([body.updateAvailable, body.forceUpdate], [true, true]);
        } finally {
            await configured.close();
        }
    });

    it("is not told about a draft, and is told nothing once the announcement is withdrawn", async () => {
        const boss = await createUser();
        const draft = await createDraft(boss);
        assert.equal((await check("android")).json().latestVersion, null);
        await admin("POST", `/${draft.id}/publish`, boss);
        assert.equal((await check("android")).json().latestVersion, "1.0.2");
        await admin("POST", `/${draft.id}/withdraw`, boss);
        const body = (await check("android", "?version=0.0.1")).json();
        assert.equal(body.latestVersion, null);
        assert.deepEqual([body.updateAvailable, body.forceUpdate], [false, false]);
    });

    it("chooses the most recently published announcement if the database holds two for a platform", async () => {
        const boss = await createUser();
        // Not reachable through the API (publishing refuses an overlap); inserted directly to prove the answer is deterministic anyway.
        const insert = (title: string, version: string, publishedAt: string, id: string) =>
            database.exec(
                `INSERT INTO app_update_announcements (id, title, latest_version, platforms, status, published_at, update_urls, created_by_user_id)
                 VALUES ('${id}', '${title}', '${version}', ARRAY['android'], 'published', '${publishedAt}', '{"android":"https://play.google.com/store/apps/details?id=x.y"}', '${boss.id}')`
            );
        await insert("Older", "1.0.1", "2026-01-01T00:00:00Z", "00000000-0000-4000-8000-000000000001");
        await insert("Newest", "1.0.3", "2026-03-01T00:00:00Z", "00000000-0000-4000-8000-000000000002");
        await insert("Middle", "1.0.2", "2026-02-01T00:00:00Z", "00000000-0000-4000-8000-000000000003");
        assert.equal((await check("android")).json().title, "Newest");

        // Same moment: the larger id wins, every time.
        await database.exec(`UPDATE app_update_announcements SET published_at = '2026-03-01T00:00:00Z'`);
        const answers = new Set<string>();
        for (let i = 0; i < 5; i += 1) answers.add((await check("android")).json().announcementId);
        assert.deepEqual([...answers], ["00000000-0000-4000-8000-000000000003"]);
    });

    it("keeps the configured link for a platform the announcement gives none (the web app)", async () => {
        const configured = await buildApp(database, envPolicies({ HEALTHAGE_WEB_URL: "https://app.healthage.example.com" }));
        try {
            const boss = await createUser();
            await createPublished(boss, { platforms: ["web"], updateUrls: {} });
            const body = (await configured.inject({ method: "GET", url: "/api/v1/app-version/web" })).json();
            assert.equal(body.updateUrl, "https://app.healthage.example.com");
            assert.equal(body.title, "HealthAge 1.0.2");
        } finally {
            await configured.close();
        }
    });

    it("serves the configuration, never an error, when the announcements cannot be read", async () => {
        const failing = Fastify({ logger: false });
        failing.setValidatorCompiler(validatorCompiler);
        failing.setSerializerCompiler(serializerCompiler);
        await failing.register(errorHandlerPlugin);
        await failing.register(appVersionRoutes, {
            prefix: "/api/v1/app-version",
            policies: envPolicies({ APP_VERSION_ANDROID_LATEST: "1.0.3" }),
            findPublished: async () => {
                throw new Error("database is down");
            },
        });
        await failing.ready();
        try {
            const response = await failing.inject({ method: "GET", url: "/api/v1/app-version/android" });
            assert.equal(response.statusCode, 200);
            assert.equal(response.json().latestVersion, "1.0.3");
            assert.equal(response.json().title, undefined);
        } finally {
            await failing.close();
        }
    });

    it("still refuses an unsupported platform", async () => {
        assert.equal((await check("linux")).statusCode, 400);
    });
});

describe("notification mode", () => {
    it("is update_only unless an administrator chooses otherwise, so an older Admin Site changes nothing", async () => {
        const boss = await createUser();
        const draft = await createDraft(boss);
        assert.equal(draft.notificationMode, "update_only");
        await admin("POST", `/${draft.id}/publish`, boss);
        const served = (await check("android")).json();
        assert.equal(served.announcementId, draft.id);
        assert.equal("notificationMode" in served, false, "an update_only answer is exactly what it was before");
    });

    it("tells every platform it targets that the announcement is for everyone, up to date or not", async () => {
        const boss = await createUser();
        const published = await createPublished(boss, {
            notificationMode: "announce_to_all",
            platforms: [...APP_VERSION_PLATFORMS],
            updateUrls: {
                android: "https://play.google.com/store/apps/details?id=com.wtt.healthAge",
                ios: "https://apps.apple.com/in/app/health-age/id6744716742",
                "windows-store": "https://apps.microsoft.com/detail/9P8MFP2CBVL5",
                "windows-direct": "https://downloads.example.com/healthage.exe",
                macos: "https://downloads.example.com/healthage.dmg",
            },
        });
        assert.equal(published.notificationMode, "announce_to_all");

        for (const platform of APP_VERSION_PLATFORMS) {
            const onLatest = (await check(platform, "?version=1.0.2")).json();
            assert.equal(onLatest.notificationMode, "announce_to_all", platform);
            assert.equal(onLatest.announcementId, published.id, platform);
            assert.equal(onLatest.releaseNotes, "Performance improvements and bug fixes.", platform);
            assert.deepEqual([onLatest.updateAvailable, onLatest.forceUpdate], [false, false], platform);

            const older = (await check(platform, "?version=1.0.1")).json();
            assert.equal(older.notificationMode, "announce_to_all", platform);
            assert.deepEqual([older.updateAvailable, older.forceUpdate], [true, false], platform);
        }
    });

    it("keeps a mandatory update's minimum and who is forced exactly as they were", async () => {
        const boss = await createUser();
        await createPublished(boss, { latestVersion: "1.0.10", updateType: "mandatory", minimumSupportedVersion: "1.0.5", notificationMode: "announce_to_all" });
        const at = async (version: string) => {
            const body = (await check("android", `?version=${version}`)).json();
            assert.equal(body.minimumSupportedVersion, "1.0.5");
            assert.equal(body.updateType, "mandatory");
            return [body.updateAvailable, body.forceUpdate];
        };
        assert.deepEqual(await at("1.0.4"), [true, true]);
        assert.deepEqual(await at("1.0.5"), [true, false]);
        assert.deepEqual(await at("1.0.10"), [false, false]);
    });

    it("is gone from the public answer once the announcement is withdrawn", async () => {
        const boss = await createUser();
        const published = await createPublished(boss, { notificationMode: "announce_to_all" });
        await admin("POST", `/${published.id}/withdraw`, boss);
        const body = (await check("android")).json();
        assert.equal(body.notificationMode, undefined);
        assert.equal(body.announcementId, undefined);
    });

    it("can be changed on a draft, is kept by an edit that does not mention it, and the change is on record", async () => {
        const boss = await createUser();
        const draft = await createDraft(boss, { notificationMode: "announce_to_all" });
        const untouched = (await admin("PATCH", `/${draft.id}`, boss, { title: "Renamed" })).json();
        assert.equal(untouched.notificationMode, "announce_to_all");
        const changed = (await admin("PATCH", `/${draft.id}`, boss, { notificationMode: "update_only" })).json();
        assert.equal(changed.notificationMode, "update_only");

        const history = (await admin("GET", `/${draft.id}/history`, boss)).json().items;
        assert.equal(history[0].metadata.notificationMode, "announce_to_all", "recorded when the draft was created");
        assert.deepEqual(history[2].metadata.changes, { notificationMode: { from: "announce_to_all", to: "update_only" } });
    });

    it("accepts only the two modes, and publishes an announcement to everyone only with release notes", async () => {
        const boss = await createUser();
        for (const bad of ["everyone", "", null]) {
            assert.equal((await admin("POST", "/", boss, draftBody({ notificationMode: bad }))).statusCode, 400, JSON.stringify(bad));
        }
        const draft = await createDraft(boss, { notificationMode: "announce_to_all", releaseNotes: null });
        const refused = await admin("POST", `/${draft.id}/publish`, boss);
        assert.equal(refused.statusCode, 400);
        assert.match(refused.json().error.details.fields.releaseNotes, /release notes/);
        assert.equal((await check("android")).json().announcementId, undefined, "nothing went live");
    });
});

describe("migration 0016: the notification mode column", () => {
    const migrationsDir = path.resolve(__dirname, "../../../migrations");
    const TAG = "0016_app_update_notification_mode";

    it("is journalled after the migration before it, with a later timestamp (drizzle skips an older one)", () => {
        const { entries } = JSON.parse(fs.readFileSync(path.join(migrationsDir, "meta", "_journal.json"), "utf8")) as {
            entries: Array<{ idx: number; when: number; tag: string }>;
        };
        const index = entries.findIndex((entry) => entry.tag === TAG);
        assert.ok(index > 0, "listed in the journal");
        assert.equal(entries[index]!.idx, entries[index - 1]!.idx + 1);
        assert.ok(entries[index]!.when > entries[index - 1]!.when);
    });

    it("turns announcements that already exist, published ones included, into update_only", async () => {
        // The "before" database: every migration up to, but not including, this one.
        const before = fs.mkdtempSync(path.join(os.tmpdir(), "healthage-migrations-0016-"));
        const client = new PGlite();
        try {
            fs.cpSync(migrationsDir, before, { recursive: true });
            const journalPath = path.join(before, "meta", "_journal.json");
            const journal = JSON.parse(fs.readFileSync(journalPath, "utf8")) as { entries: Array<{ idx: number; tag: string }> };
            const cutoff = journal.entries.find((entry) => entry.tag === TAG)!.idx;
            journal.entries = journal.entries.filter((entry) => entry.idx < cutoff);
            fs.writeFileSync(journalPath, JSON.stringify(journal, null, 2));

            const db = drizzle(client);
            await migrate(db, { migrationsFolder: before });
            await client.exec(
                `INSERT INTO app_update_announcements (title, latest_version, platforms, status, published_at)
                 VALUES ('Live before the upgrade', '1.0.2', ARRAY['android'], 'published', now())`
            );

            await migrate(db, { migrationsFolder: migrationsDir });
            const { rows } = await client.query<{ title: string; status: string; notification_mode: string }>(
                `SELECT title, status, notification_mode FROM app_update_announcements`
            );
            assert.deepEqual(rows, [{ title: "Live before the upgrade", status: "published", notification_mode: "update_only" }]);
        } finally {
            await client.close();
            fs.rmSync(before, { recursive: true, force: true });
        }
    });
});

describe("the database", () => {
    it("refuses a platform, a status or a type the apps do not know, whatever wrote it", async () => {
        const insert = (columns: string, values: string) =>
            database.exec(`INSERT INTO app_update_announcements (title, latest_version, ${columns}) VALUES ('t', '1.0.0', ${values})`);
        await assert.rejects(insert("platforms", `ARRAY['linux']`));
        await assert.rejects(insert("platforms", `ARRAY[]::text[]`));
        await assert.rejects(insert("platforms, status", `ARRAY['android'], 'archived'`));
        await assert.rejects(insert("platforms, update_type", `ARRAY['android'], 'sometimes'`));
        await assert.rejects(insert("platforms, notification_mode", `ARRAY['android'], 'everyone'`));
        await assert.rejects(insert("platforms, status", `ARRAY['android'], 'published'`), "published without a published_at");
        await assert.rejects(insert("platforms, status", `ARRAY['android'], 'withdrawn'`), "withdrawn without a withdrawn_at");
        await insert("platforms", `ARRAY['android', 'web']`);
    });
});
