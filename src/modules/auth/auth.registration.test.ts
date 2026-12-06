/**
 * Registration under concurrency. In-memory Postgres (PGlite) with the project's migrations and the real authentication
 * routes. No email is sent and no real service is contacted.
 */
import "../shopify/shopify.test-env";

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import Fastify, { type FastifyInstance } from "fastify";
import { serializerCompiler, validatorCompiler } from "fastify-type-provider-zod";

import { authPlugin } from "@plugins/auth.plugin";
import { errorHandlerPlugin } from "@plugins/error-handler.plugin";
import { createTestDatabase, type TestDatabase } from "../shopify/shopify.pglite.test-env";
import { authRoutes } from "./auth.route";

describe("registering the same address twice at once", () => {
    let database: TestDatabase;
    let app: FastifyInstance;

    before(async () => {
        database = await createTestDatabase();
        app = Fastify({ logger: false });
        app.setValidatorCompiler(validatorCompiler);
        app.setSerializerCompiler(serializerCompiler);
        app.decorate("db", database.db);
        await app.register(authPlugin);
        await app.register(errorHandlerPlugin);
        await app.register(authRoutes, { prefix: "/api/v1/auth" });
        await app.ready();
    });

    after(async () => {
        await app.close();
        await database.close();
    });

    const register = (email: string) =>
        app.inject({
            method: "POST",
            url: "/api/v1/auth/register",
            payload: { name: "Test Person", email, password: "a-long-test-password" },
        });

    it("creates one account and answers the other request as a duplicate, not as a server error", async () => {
        const responses = await Promise.all([register("twice@example.com"), register("Twice@Example.com")]);

        assert.deepEqual(responses.map((response) => response.statusCode).sort(), [201, 409]);
        const refused = responses.find((response) => response.statusCode === 409)!;
        assert.deepEqual(refused.json().error, { code: "CONFLICT", message: "Email already exists", details: null });
        assert.equal((await database.rows("SELECT id FROM users WHERE email = 'twice@example.com'")).length, 1);
    });

    it("answers a later duplicate exactly the same way", async () => {
        assert.equal((await register("later@example.com")).statusCode, 201);
        const again = await register("later@example.com");

        assert.equal(again.statusCode, 409);
        assert.deepEqual(again.json().error, { code: "CONFLICT", message: "Email already exists", details: null });
    });

    it("leaves a first registration unchanged", async () => {
        const response = await register("first@example.com");
        const body = response.json();

        assert.equal(response.statusCode, 201);
        assert.equal(typeof body.accessToken, "string");
        assert.deepEqual(Object.keys(body.user).sort(), ["email", "hasAccess", "id", "isEmailVerified", "name", "role", "status"]);
        assert.deepEqual([body.user.role, body.user.status, body.user.hasAccess, body.user.isEmailVerified], ["user", "active", false, true]);
    });
});
