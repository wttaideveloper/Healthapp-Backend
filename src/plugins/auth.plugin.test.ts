/**
 * What a request must carry to be treated as signed in. Protects the sign-in token library (@fastify/jwt and its
 * fast-jwt engine): the dependency can be upgraded without changing who is let in. In-memory Postgres (PGlite) with the
 * project's migrations; no network.
 */
import "../modules/shopify/shopify.test-env";

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import Fastify, { type FastifyInstance } from "fastify";
import { serializerCompiler, validatorCompiler } from "fastify-type-provider-zod";

import { authPlugin } from "@plugins/auth.plugin";
import { errorHandlerPlugin } from "@plugins/error-handler.plugin";
import { createTestDatabase, type TestDatabase } from "../modules/shopify/shopify.pglite.test-env";

const ADMIN_ID = "00000000-0000-4000-8000-000000000001";
const USER_ID = "00000000-0000-4000-8000-000000000002";
const DISABLED_ID = "00000000-0000-4000-8000-000000000003";
const NOW = () => Math.floor(Date.now() / 1000);

const base64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

describe("sign-in tokens", () => {
    let database: TestDatabase;
    let app: FastifyInstance;

    const sign = (claims: Record<string, unknown>, options: Record<string, unknown> = {}) =>
        app.jwt.sign(claims as never, options as never);
    const asUser = (token: string, url = "/who") =>
        app.inject({ method: "GET", url, headers: { authorization: `Bearer ${token}` } });

    before(async () => {
        database = await createTestDatabase();
        await database.exec(`
            INSERT INTO users (id, name, email, password_hash, role, status, is_email_verified) VALUES
              ('${ADMIN_ID}', 'Admin', 'admin@example.com', 'x', 'admin', 'active', true),
              ('${USER_ID}', 'User', 'user@example.com', 'x', 'user', 'active', true),
              ('${DISABLED_ID}', 'Gone', 'gone@example.com', 'x', 'user', 'disabled', true);
        `);

        app = Fastify({ logger: false });
        app.setValidatorCompiler(validatorCompiler);
        app.setSerializerCompiler(serializerCompiler);
        app.decorate("db", database.db);
        await app.register(authPlugin);
        await app.register(errorHandlerPlugin);
        app.get("/who", { preHandler: app.authenticate }, async (req) => ({ id: req.authUser!.sub, role: req.authUser!.role }));
        app.get("/admin-only", { preHandler: app.authorize(["admin"]) }, async () => ({ ok: true }));
        await app.ready();
    });

    after(async () => {
        await app.close();
        await database.close();
    });

    it("accepts a token this server signed for an active account", async () => {
        const response = await asUser(sign({ sub: USER_ID, role: "user", email: "user@example.com" }));
        assert.equal(response.statusCode, 200);
        assert.deepEqual(response.json(), { id: USER_ID, role: "user" });
    });

    it("lets an administrator token into an administrator route and keeps an ordinary user out", async () => {
        const admin = await asUser(sign({ sub: ADMIN_ID, role: "admin", email: "admin@example.com" }), "/admin-only");
        const user = await asUser(sign({ sub: USER_ID, role: "user", email: "user@example.com" }), "/admin-only");
        assert.equal(admin.statusCode, 200);
        assert.equal(user.statusCode, 403);
    });

    it("refuses a request with no token, an empty token or garbage", async () => {
        assert.equal((await app.inject({ method: "GET", url: "/who" })).statusCode, 401);
        assert.equal((await asUser("")).statusCode, 401);
        assert.equal((await asUser("not.a.token")).statusCode, 401);
    });

    it("refuses a token signed with another secret", async () => {
        const other = Fastify({ logger: false });
        await other.register((await import("@fastify/jwt")).default, { secret: "a-different-secret-that-is-long-enough-1234" });
        await other.ready();
        const forged = other.jwt.sign({ sub: ADMIN_ID, role: "admin", email: "admin@example.com" });
        await other.close();

        assert.equal((await asUser(forged, "/admin-only")).statusCode, 401);
    });

    it("refuses a token whose contents were changed after it was signed", async () => {
        const [header, , signature] = sign({ sub: USER_ID, role: "user", email: "user@example.com" }).split(".");
        const promoted = `${header}.${base64url({ sub: USER_ID, role: "admin", email: "user@example.com", iat: NOW() })}.${signature}`;

        assert.equal((await asUser(promoted, "/admin-only")).statusCode, 401);
    });

    it("refuses an unsigned token that claims no algorithm", async () => {
        const claims = { sub: ADMIN_ID, role: "admin", email: "admin@example.com", iat: NOW() };
        const unsigned = `${base64url({ alg: "none", typ: "JWT" })}.${base64url(claims)}.`;

        assert.equal((await asUser(unsigned, "/admin-only")).statusCode, 401);
        assert.equal((await asUser(unsigned.slice(0, -1), "/admin-only")).statusCode, 401);
    });

    it("refuses an expired token and says so", async () => {
        const expired = sign({ sub: USER_ID, role: "user", email: "user@example.com", iat: NOW() - 3600 }, { expiresIn: 60 });
        const response = await asUser(expired);

        assert.equal(response.statusCode, 401);
        assert.equal(response.json().error.message, "Access token has expired");
    });

    it("refuses a signed token that lacks the claims every check depends on", async () => {
        assert.equal((await asUser(sign({ sub: USER_ID }))).statusCode, 401);
        assert.equal((await asUser(sign({ role: "user" }))).statusCode, 401);
    });

    it("refuses a token of a deactivated account, and of an account that does not exist", async () => {
        const disabled = await asUser(sign({ sub: DISABLED_ID, role: "user", email: "gone@example.com" }));
        const missing = await asUser(sign({ sub: "00000000-0000-4000-8000-0000000000ff", role: "user", email: "no@example.com" }));

        assert.equal(disabled.statusCode, 401);
        assert.equal(disabled.json().error.message, "This account has been deactivated");
        assert.equal(missing.statusCode, 401);
    });
});
