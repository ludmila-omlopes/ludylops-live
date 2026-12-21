import { readMigrationFiles } from "drizzle-orm/migrator";
import journal from "../../../drizzle/meta/_journal.json";

/**
 * Versioned migrations: `drizzle/*.sql` is the source of truth for every database.
 * The history table has the exact format used by `drizzle-kit migrate`.
 */
export type MigrationConnection = { query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> };
export type CatalogObject = { table: string; definition: string };
export type CatalogDifference = { missing: string[]; unexpected: string[]; unmanagedTables: string[] };

export class MigrationError extends Error {
  constructor(public readonly code: "history_missing" | "history_exists" | "history_unknown" | "schema_differs", public readonly difference?: CatalogDifference) {
    super(code);
  }
}

/** Databases created before versioned migrations were kept in step up to this one with `db:push`. */
export const ADOPTION_TAG = "0030_game_owned";
/** Restored by 0031, so their absence does not block adoption. */
const RECONCILED_LATER = ["game_suggestions_steam_app_id_idx", "video_suggestions_status_check"];

export function listMigrations(folder = "drizzle") {
  const files = readMigrationFiles({ migrationsFolder: folder });
  return files.map((file, index) => ({ tag: journal.entries[index].tag, when: file.folderMillis, hash: file.hash, statements: file.sql }));
}
export type Migration = ReturnType<typeof listMigrations>[number];

export function migrationsUntil(migrations: Migration[], tag: string) {
  const index = migrations.findIndex(migration => migration.tag === tag);
  if (index < 0) throw new Error(`Unknown migration ${tag}`);
  return migrations.slice(0, index + 1);
}

export async function readCatalog(connection: MigrationConnection): Promise<CatalogObject[]> {
  // NOT NULL is compared through is_nullable: PostgreSQL 18+ also lists it as a constraint.
  const { rows } = await connection.query(`
    select table_name as "table", concat_ws(' ', 'column', table_name || '.' || column_name, data_type || coalesce('(' || character_maximum_length || ')', ''),
      case is_nullable when 'NO' then 'not null' end, 'default ' || column_default) as definition
      from information_schema.columns where table_schema = 'public'
    union all select tablename, indexdef from pg_indexes where schemaname = 'public'
    union all select t.relname, concat_ws(' ', 'constraint', t.relname || '.' || c.conname, pg_get_constraintdef(c.oid))
      from pg_constraint c join pg_class t on t.oid = c.conrelid join pg_namespace n on n.oid = t.relnamespace
      where n.nspname = 'public' and c.contype <> 'n'`);
  return rows.map(row => ({ table: String(row.table), definition: String(row.definition) }));
}

export function compareCatalogs(expected: CatalogObject[], actual: CatalogObject[]): CatalogDifference {
  const managed = new Set(expected.map(object => object.table));
  const expectedDefinitions = new Set(expected.map(object => object.definition));
  const actualDefinitions = new Set(actual.map(object => object.definition));
  return {
    missing: [...expectedDefinitions].filter(definition => !actualDefinitions.has(definition)).sort(),
    unexpected: actual.filter(object => managed.has(object.table) && !expectedDefinitions.has(object.definition)).map(object => object.definition).sort(),
    unmanagedTables: [...new Set(actual.map(object => object.table))].filter(table => !managed.has(table)).sort(),
  };
}

export const isSameSchema = (difference: CatalogDifference) => !difference.missing.length && !difference.unexpected.length;

function withoutReconciledLater(difference: CatalogDifference): CatalogDifference {
  const known = (definition: string) => RECONCILED_LATER.some(name => definition.includes(name));
  return { ...difference, missing: difference.missing.filter(definition => !known(definition)) };
}

/** Last applied migration, or null when the database has no history. */
async function readLastApplied(connection: MigrationConnection): Promise<number | null> {
  const { rows: [table] } = await connection.query("select to_regclass('drizzle.__drizzle_migrations') is not null as present");
  if (!table.present) return null;
  const { rows: [last] } = await connection.query("select max(created_at)::text as last from drizzle.__drizzle_migrations");
  return last.last === null ? null : Number(last.last);
}

async function splitByHistory(connection: MigrationConnection, migrations: Migration[]) {
  const last = await readLastApplied(connection);
  // A newer or unknown entry means this checkout is not the one that manages the database.
  if (last !== null && !migrations.some(migration => migration.when === last)) throw new MigrationError("history_unknown");
  const applied = migrations.filter(migration => last !== null && migration.when <= last);
  return { applied, pending: migrations.slice(applied.length), adopted: applied.some(migration => migration.tag === ADOPTION_TAG) };
}

/** Until 0031 runs, the objects it restores may be absent. */
function compareWithApplied(expected: CatalogObject[], actual: CatalogObject[], applied: Migration[]) {
  const difference = compareCatalogs(expected, actual);
  return applied.at(-1)?.tag === ADOPTION_TAG ? withoutReconciledLater(difference) : difference;
}

async function inTransaction<T>(connection: MigrationConnection, mode: "read only" | "read write", work: () => Promise<T>) {
  await connection.query(`begin isolation level ${mode === "read only" ? "repeatable read" : "read committed"} ${mode}`);
  try {
    if (mode === "read write") {
      await connection.query("set local lock_timeout = '5s'");
      await connection.query("select pg_advisory_xact_lock(hashtextextended('schema-migrations', 0))");
    }
    const result = await work();
    await connection.query("commit");
    return result;
  } catch (error) {
    await connection.query("rollback").catch(() => undefined);
    throw error;
  }
}

async function recordMigrations(connection: MigrationConnection, migrations: Migration[]) {
  await connection.query("create schema if not exists drizzle");
  await connection.query("create table if not exists drizzle.__drizzle_migrations (id serial primary key, hash text not null, created_at bigint)");
  for (const migration of migrations)
    await connection.query("insert into drizzle.__drizzle_migrations (hash, created_at) values ($1, $2)", [migration.hash, migration.when]);
}

type ExpectedCatalog = (migrations: Migration[]) => Promise<CatalogObject[]>;

/**
 * Read-only. Compares the database with what its applied migrations should have produced.
 * A history that stops before ADOPTION_TAG is stale: later changes came from `db:push`.
 */
export async function checkMigrations(connection: MigrationConnection, migrations: Migration[], expectedCatalog: ExpectedCatalog) {
  const state = await inTransaction(connection, "read only", async () => ({ ...await splitByHistory(connection, migrations), catalog: await readCatalog(connection) }));
  const baseline = state.adopted ? state.applied : migrationsUntil(migrations, ADOPTION_TAG);
  return {
    adopted: state.adopted,
    recordedUntil: state.applied.at(-1)?.tag ?? null,
    comparedWith: baseline.at(-1)!.tag,
    pending: migrations.slice(baseline.length).map(migration => migration.tag),
    difference: compareWithApplied(await expectedCatalog(baseline), state.catalog, baseline),
  };
}

/** Completes the history up to ADOPTION_TAG. Runs no migration and changes no application table. */
export async function adoptMigrations(connection: MigrationConnection, migrations: Migration[], expectedCatalog: ExpectedCatalog) {
  const baseline = migrationsUntil(migrations, ADOPTION_TAG);
  const expected = await expectedCatalog(baseline);
  return inTransaction(connection, "read write", async () => {
    const { applied, adopted } = await splitByHistory(connection, migrations);
    if (adopted) throw new MigrationError("history_exists");
    const difference = compareWithApplied(expected, await readCatalog(connection), baseline);
    if (!isSameSchema(difference)) throw new MigrationError("schema_differs", difference);
    const missing = baseline.slice(applied.length);
    await recordMigrations(connection, missing);
    return missing.map(migration => migration.tag);
  });
}

/** Applies pending migrations in one transaction, only if the database matches its own history. */
export async function applyMigrations(connection: MigrationConnection, migrations: Migration[], expectedCatalog: ExpectedCatalog) {
  return inTransaction(connection, "read write", async () => {
    const { applied, pending } = await splitByHistory(connection, migrations);
    const catalog = await readCatalog(connection);
    if (!applied.length && catalog.length) throw new MigrationError("history_missing");
    if (applied.length) {
      const difference = compareWithApplied(await expectedCatalog(applied), catalog, applied);
      if (!isSameSchema(difference)) throw new MigrationError("schema_differs", difference);
    }
    for (const migration of pending) for (const statement of migration.statements) await connection.query(statement);
    await recordMigrations(connection, pending);
    return pending.map(migration => migration.tag);
  });
}
