import { randomUUID } from "node:crypto";
import { Client, Pool, neonConfig } from "@neondatabase/serverless";
import { drizzle as drizzleNeon } from "drizzle-orm/neon-serverless";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import ws from "ws";
import { createDisposableDatabase, expectedCatalog } from "@/lib/db/disposable-database";
import { applyMigrations, listMigrations } from "@/lib/db/migrations";
import * as schema from "@/lib/db/schema";

export type FlowDatabase = ReturnType<typeof drizzleNeon<typeof schema>>;
type OpenDatabase = { db: FlowDatabase; close: () => Promise<void> };

/** Embedded PostgreSQL: runs anywhere, but on a single connection, so it cannot show races inside transactions. */
export async function openEmbeddedDatabase(): Promise<OpenDatabase> {
  const client = await createDisposableDatabase();
  // Same query API as the production driver; only the connection differs.
  return { db: drizzlePglite({ client, schema }) as unknown as FlowDatabase, close: () => client.close() };
}

/** Real PostgreSQL through the production driver, in a database of its own. Local test server only. */
export async function openPostgresDatabase(url: string): Promise<OpenDatabase> {
  const parsed = new URL(url);
  if (parsed.hostname !== "127.0.0.1" || parsed.pathname !== "/modules_185_test") throw new Error("Dedicated local modules_185_test required");
  neonConfig.webSocketConstructor = ws as NonNullable<typeof neonConfig.webSocketConstructor>;
  neonConfig.wsProxy = () => `127.0.0.1:${process.env.MODULE_TEST_WS_PORT ?? "55479"}`;
  neonConfig.useSecureWebSocket = false; neonConfig.pipelineConnect = false; neonConfig.pipelineTLS = false;

  const name = `flows_${randomUUID().replaceAll("-", "")}`;
  const admin = new Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  parsed.pathname = `/${name}`;
  const pool = new Pool({ connectionString: parsed.toString(), max: 10 });
  const close = async () => {
    await pool.end();
    // The pool returns before the server drops its connections, and killing them surfaces as uncaught errors.
    for (let attempt = 0; attempt < 50; attempt++) {
      const { rows } = await admin.query("SELECT 1 FROM pg_stat_activity WHERE datname = $1", [name]);
      if (!rows.length) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.end();
  };
  try {
    const client = await pool.connect();
    try { await applyMigrations(client, listMigrations(), expectedCatalog); } finally { client.release(); }
  } catch (error) { await close(); throw error; }
  return { db: drizzleNeon({ client: pool, schema }), close };
}
