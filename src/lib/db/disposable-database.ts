import { PGlite } from "@electric-sql/pglite";
import { applyMigrations, listMigrations, readCatalog, type Migration, type MigrationConnection } from "./migrations";

/** In-memory PostgreSQL built from the migrations. For tests and schema checks only; nothing is persisted. */
export async function createDisposableDatabase(migrations: Migration[] = listMigrations()) {
  const database = new PGlite();
  await applyMigrations(asConnection(database), migrations, expectedCatalog);
  return database;
}

/** Like the real drivers, text without values may hold several statements. */
export function asConnection(database: PGlite): MigrationConnection {
  return {
    query: async (text, values) => {
      const result = values ? await database.query(text, values) : (await database.exec(text)).at(-1);
      return { rows: (result?.rows ?? []) as Record<string, unknown>[] };
    },
  };
}

export async function expectedCatalog(migrations: Migration[]) {
  const database = await createDisposableDatabase(migrations);
  try { return await readCatalog(asConnection(database)); } finally { await database.close(); }
}
