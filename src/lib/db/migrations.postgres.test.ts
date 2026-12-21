import { randomUUID } from "node:crypto";
import ws from "ws";
import { Client, neonConfig } from "@neondatabase/serverless";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectedCatalog } from "./disposable-database";
import { ADOPTION_TAG, adoptMigrations, applyMigrations, checkMigrations, listMigrations, migrationsUntil } from "./migrations";

const url = process.env.MODULE_TEST_DATABASE_URL;

// The unit suite uses an embedded PostgreSQL; this one proves the same path on the server version we run.
describe.skipIf(!url)("Versioned migrations on PostgreSQL", { timeout: 60_000 }, () => {
  const name = `migrations_${randomUUID().replaceAll("-", "")}`;
  const migrations = listMigrations();
  let admin: Client, client: Client;
  beforeAll(async () => {
    const parsed = new URL(url!);
    if (parsed.hostname !== "127.0.0.1" || parsed.pathname !== "/modules_185_test") throw Error("Dedicated local modules_185_test required");
    neonConfig.webSocketConstructor = ws as NonNullable<typeof neonConfig.webSocketConstructor>;
    neonConfig.wsProxy = () => `127.0.0.1:${process.env.MODULE_TEST_WS_PORT ?? "55479"}`;
    neonConfig.useSecureWebSocket = false; neonConfig.pipelineConnect = false; neonConfig.pipelineTLS = false;
    admin = new Client({ connectionString: url }); await admin.connect(); await admin.query(`CREATE DATABASE ${name}`);
    parsed.pathname = `/${name}`;
    client = new Client({ connectionString: parsed.toString() }); await client.connect();
  });
  afterAll(async () => { if (client) await client.end(); if (admin) { await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin.end(); } });

  it("adopts an existing database and brings it up to date", async () => {
    await applyMigrations(client, migrationsUntil(migrations, ADOPTION_TAG), expectedCatalog);
    await client.query("DROP SCHEMA drizzle CASCADE");
    await adoptMigrations(client, migrations, expectedCatalog);
    await applyMigrations(client, migrations, expectedCatalog);
    expect(await checkMigrations(client, migrations, expectedCatalog)).toMatchObject({ adopted: true, pending: [], difference: { missing: [], unexpected: [], unmanagedTables: [] } });
  });
});
