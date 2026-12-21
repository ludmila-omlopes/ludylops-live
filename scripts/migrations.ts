import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { Client, neonConfig, type WebSocketConstructor } from "@neondatabase/serverless";
import ws from "ws";

import { expectedCatalog } from "../src/lib/db/disposable-database";
import { adoptMigrations, applyMigrations, checkMigrations, isSameSchema, listMigrations, MigrationError, type MigrationConnection } from "../src/lib/db/migrations";
import { loadDatabaseEnv } from "./database-env";

type Connection = MigrationConnection & { connect(): Promise<unknown>; end(): Promise<void> };
type Dependencies = { loadEnv(): string | undefined; createConnection(url: string): Connection; print(message: string): void };

const defaults: Dependencies = {
  loadEnv: loadDatabaseEnv,
  createConnection: connectionString => {
    neonConfig.webSocketConstructor = ws as WebSocketConstructor;
    return new Client({ connectionString, connectionTimeoutMillis: 10_000, query_timeout: 60_000 });
  },
  print: message => console.info(message),
};

const usage = "Usage: npm run db:check | npm run db:adopt -- --apply | npm run db:migrate -- --apply";

/** Never prints the URL, credentials or raw database errors: only tags, codes and schema definitions. */
export async function runMigrationsCli(args: string[], dependencies: Dependencies = defaults): Promise<number> {
  const { print } = dependencies;
  const [mode, ...flags] = args;
  const writes = mode === "adopt" || mode === "migrate";
  if (!(mode === "check" && !flags.length) && !(writes && (!flags.length || (flags.length === 1 && flags[0] === "--apply")))) { print(usage); return 2; }
  if (writes && !flags.length) { print("Recusado: este comando escreve no banco e exige --apply. Use db:check para conferir antes."); return 2; }
  const url = dependencies.loadEnv()?.trim();
  if (!url || !/^postgres(ql)?:\/\//.test(url)) { print("DATABASE_URL ausente ou inválida; nenhuma conexão foi feita."); return 2; }
  const connection = dependencies.createConnection(url);
  try {
    await connection.connect();
    const migrations = listMigrations();
    if (mode === "check") {
      const report = await checkMigrations(connection, migrations, expectedCatalog);
      print(JSON.stringify(report, null, 2));
      return isSameSchema(report.difference) && report.adopted && !report.pending.length ? 0 : 1;
    }
    const tags = mode === "adopt" ? await adoptMigrations(connection, migrations, expectedCatalog) : await applyMigrations(connection, migrations, expectedCatalog);
    print(JSON.stringify({ [mode === "adopt" ? "adopted" : "applied"]: tags }, null, 2));
    return 0;
  } catch (error) {
    if (error instanceof MigrationError) print(JSON.stringify({ error: error.code, ...error.difference }, null, 2));
    else {
      const code = (error as { code?: unknown } | null)?.code;
      print(`Falha de conexão, permissão ou SQL${typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? ` (${code})` : ""}. Se a conexão caiu durante a gravação, rode db:check antes de repetir.`);
    }
    return 1;
  } finally {
    await connection.end().catch(() => undefined);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  void runMigrationsCli(process.argv.slice(2)).then(code => { process.exitCode = code; });
