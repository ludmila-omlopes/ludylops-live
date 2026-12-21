import { readdirSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { generateDrizzleJson, generateMigration } from "drizzle-kit/api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runMigrationsCli } from "../../../scripts/migrations";
import { asConnection, createDisposableDatabase, expectedCatalog } from "./disposable-database";
import { ADOPTION_TAG, adoptMigrations, applyMigrations, checkMigrations, compareCatalogs, isSameSchema, listMigrations, migrationsUntil, readCatalog, type Migration } from "./migrations";
import * as schema from "./schema";

const migrations = listMigrations();
const baseline = migrationsUntil(migrations, ADOPTION_TAG);
const open: PGlite[] = [];
const track = (database: PGlite) => { open.push(database); return database; };
afterEach(async () => { await Promise.all(open.splice(0).map(database => database.close())); });

/** What a database maintained with `db:push` looks like: right structure, no history. */
async function pushedDatabase() {
  const database = track(await createDisposableDatabase(baseline));
  await database.exec("drop schema drizzle cascade; drop index game_suggestions_steam_app_id_idx; alter table video_suggestions drop constraint video_suggestions_status_check");
  return database;
}

describe("versioned migrations", { timeout: 60_000 }, () => {
  it("lists every SQL file once, in strictly increasing order", () => {
    // Superseded drafts that never entered the journal; their tables come from 0001_lively_risque and later.
    const orphans = ["0001_loose_miek", "0001_wealthy_brother_voodoo"];
    const files = readdirSync("drizzle").filter(name => name.endsWith(".sql")).map(name => name.slice(0, -4));
    expect(files.filter(name => !orphans.includes(name)).sort()).toEqual(migrations.map(migration => migration.tag).sort());
    // The migrator skips anything not newer than the last applied entry.
    for (let index = 1; index < migrations.length; index++) expect(migrations[index].when, migrations[index].tag).toBeGreaterThan(migrations[index - 1].when);
  });

  it("builds exactly the schema the code declares", async () => {
    const declared = track(new PGlite());
    const empty = generateDrizzleJson({});
    for (const statement of await generateMigration(empty, generateDrizzleJson(schema, empty.id))) await declared.exec(statement);
    const difference = compareCatalogs(await readCatalog(asConnection(declared)), await expectedCatalog(migrations));
    // Failing here means schema.ts changed without `npm run db:generate`, or the SQL was edited.
    expect(difference).toEqual({ missing: [], unexpected: [], unmanagedTables: [] });
  });

  it("applies pending migrations once and then reports a clean database", async () => {
    const connection = asConnection(track(new PGlite()));
    expect(await applyMigrations(connection, migrations, expectedCatalog)).toHaveLength(migrations.length);
    expect(await applyMigrations(connection, migrations, expectedCatalog)).toEqual([]);
    const report = await checkMigrations(connection, migrations, expectedCatalog);
    expect(report).toMatchObject({ adopted: true, pending: [] });
    expect(isSameSchema(report.difference)).toBe(true);
  });

  it("rolls everything back when one migration fails", async () => {
    const database = track(await createDisposableDatabase());
    const broken = (tag: string, statement: string, offset: number): Migration => ({ tag, when: migrations.at(-1)!.when + offset, hash: tag, statements: [statement] });
    await expect(applyMigrations(asConnection(database), [...migrations, broken("ok", "create table half_done (id int)", 1), broken("bad", "select 1/0", 2)], expectedCatalog)).rejects.toThrow();
    expect((await database.query("select to_regclass('half_done') as name")).rows).toEqual([{ name: null }]);
    expect((await checkMigrations(asConnection(database), migrations, expectedCatalog)).adopted).toBe(true);
  });
});

describe("adopting a database without history", { timeout: 60_000 }, () => {
  it("records the history without touching data, then applies only what is new", async () => {
    const database = await pushedDatabase();
    const connection = asConnection(database);
    // 0021 would overwrite this if it ever ran again.
    await database.exec("update creators set display_name = 'Nome personalizado' where id = 'creator_ludylops'");
    await expect(applyMigrations(connection, migrations, expectedCatalog)).rejects.toMatchObject({ code: "history_missing" });
    const before = await checkMigrations(connection, migrations, expectedCatalog);
    expect(before.adopted).toBe(false);
    expect(isSameSchema(before.difference)).toBe(true);
    expect(await adoptMigrations(connection, migrations, expectedCatalog)).toHaveLength(baseline.length);
    await expect(adoptMigrations(connection, migrations, expectedCatalog)).rejects.toMatchObject({ code: "history_exists" });
    expect(await applyMigrations(connection, migrations, expectedCatalog)).toEqual(migrations.slice(baseline.length).map(migration => migration.tag));
    expect(isSameSchema((await checkMigrations(connection, migrations, expectedCatalog)).difference)).toBe(true);
    expect((await database.query("select display_name from creators where id = 'creator_ludylops'")).rows).toEqual([{ display_name: "Nome personalizado" }]);
  });

  it("completes a history that stopped while changes kept coming from db:push", async () => {
    const database = await pushedDatabase();
    const connection = asConnection(database);
    const stopped = migrationsUntil(migrations, "0012_cleanup_featured_creator_suggestions");
    await database.exec("create schema drizzle; create table drizzle.__drizzle_migrations (id serial primary key, hash text not null, created_at bigint)");
    for (const migration of stopped) await database.query("insert into drizzle.__drizzle_migrations (hash, created_at) values ($1, $2)", [migration.hash, migration.when]);
    // Trusting that history would replay 0013 onwards, seeds included.
    await expect(applyMigrations(connection, migrations, expectedCatalog)).rejects.toMatchObject({ code: "schema_differs" });
    const report = await checkMigrations(connection, migrations, expectedCatalog);
    expect(report).toMatchObject({ adopted: false, recordedUntil: stopped.at(-1)!.tag, comparedWith: ADOPTION_TAG });
    expect(isSameSchema(report.difference)).toBe(true);
    expect(await adoptMigrations(connection, migrations, expectedCatalog)).toEqual(baseline.slice(stopped.length).map(migration => migration.tag));
    await applyMigrations(connection, migrations, expectedCatalog);
    expect((await checkMigrations(connection, migrations, expectedCatalog)).pending).toEqual([]);
  });

  it("refuses a different structure, names the difference and writes nothing", async () => {
    const database = await pushedDatabase();
    await database.exec("alter table creators drop column display_name; alter table quotes add column surprise int; create table someone_elses (id int)");
    await expect(adoptMigrations(asConnection(database), migrations, expectedCatalog)).rejects.toMatchObject({
      code: "schema_differs",
      difference: { missing: [expect.stringContaining("creators.display_name")], unexpected: [expect.stringContaining("quotes.surprise")], unmanagedTables: ["someone_elses"] },
    });
    expect((await database.query("select to_regnamespace('drizzle') as name")).rows).toEqual([{ name: null }]);
  });

  it("stops when the database is ahead of this checkout", async () => {
    const connection = asConnection(track(await createDisposableDatabase()));
    await expect(applyMigrations(connection, baseline, expectedCatalog)).rejects.toMatchObject({ code: "history_unknown" });
  });
});

describe("command line", { timeout: 60_000 }, () => {
  const run = async (args: string[], url: string | undefined, connection = { query: vi.fn(), connect: vi.fn(), end: vi.fn(async () => undefined) }) => {
    const lines: string[] = [];
    const createConnection = vi.fn(() => connection);
    const code = await runMigrationsCli(args, { loadEnv: () => url, createConnection, print: line => lines.push(line) });
    return { code, output: lines.join("\n"), createConnection, connection };
  };

  it.each([[["migrate"]], [["adopt"]], [["check", "--apply"]], [[]], [["migrate", "--force"]]])("refuses %j before connecting", async args => {
    const result = await run(args, "postgres://localhost/db");
    expect(result.code).toBe(2);
    expect(result.createConnection).not.toHaveBeenCalled();
  });

  it("never prints the URL or the raw database error", async () => {
    const connection = { query: vi.fn(), connect: vi.fn(async () => { throw new Error("user:hunter2@host refused"); }), end: vi.fn(async () => undefined) };
    const result = await run(["check"], "postgres://user:hunter2@host/db", connection);
    expect(result.code).toBe(1);
    expect(result.output).not.toContain("hunter2");
    expect(connection.end).toHaveBeenCalled();
  });

  it("reports pending work with exit code 1 and a clean database with 0", async () => {
    const database = await pushedDatabase();
    const connection = { ...asConnection(database), connect: vi.fn(), end: vi.fn(async () => undefined) } as never;
    const url = "postgres://localhost/db";
    expect((await run(["check"], url, connection)).code).toBe(1);
    expect((await run(["adopt", "--apply"], url, connection)).code).toBe(0);
    expect((await run(["migrate", "--apply"], url, connection)).code).toBe(0);
    expect((await run(["check"], url, connection)).code).toBe(0);
  });
});
