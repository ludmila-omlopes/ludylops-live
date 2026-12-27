import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db/client", () => ({ getDb: () => null }));

import { pointLedger, users, viewerBalances } from "@/lib/db/schema";
import { openEmbeddedDatabase } from "@/test-support/flow-database";
import {
  adjustPipetz, deletePipetzWallet, movePipetzWallet, openPipetzWallet, refundPipetz, spendPipetz, type PipetzTx,
} from "./pipetz-wallet";

describe("pipetz wallet", { timeout: 60_000 }, () => {
  let database: Awaited<ReturnType<typeof openEmbeddedDatabase>>;
  const inTransaction = <T,>(run: (tx: PipetzTx) => Promise<T>) => database.db.transaction((tx) => run(tx as unknown as PipetzTx));
  const line = (amount: number, viewerId = "ana") => ({ viewerId, amount, kind: "teste", source: "teste", metadata: {} });
  const wallet = async (viewerId = "ana") => {
    const [row] = await database.db.select().from(viewerBalances).where(eq(viewerBalances.viewerId, viewerId));
    return row && [row.currentBalance, row.lifetimeEarned, row.lifetimeSpent];
  };
  const statement = async (viewerId = "ana") => (await database.db.select().from(pointLedger)
    .where(eq(pointLedger.viewerId, viewerId))).map((row) => row.amount).sort((a, b) => a - b);

  beforeAll(async () => { database = await openEmbeddedDatabase(); }, 60_000);
  afterAll(async () => { await database?.close(); });
  beforeEach(async () => {
    await database.db.delete(pointLedger); await database.db.delete(viewerBalances);
    for (const id of ["ana", "bia"])
      await database.db.insert(users).values({ id, youtubeChannelId: `UC-${id}`, youtubeDisplayName: id }).onConflictDoNothing();
  });

  it("opens the wallet on the first credit and keeps an existing one", async () => {
    await inTransaction((tx) => adjustPipetz(tx, line(100)));
    await inTransaction((tx) => openPipetzWallet(tx, "ana"));
    expect(await wallet()).toEqual([100, 100, 0]);
    expect(await statement()).toEqual([100]);
  });

  it("counts earning, spending, refunds and removals in the right totals", async () => {
    await inTransaction((tx) => adjustPipetz(tx, line(100)));
    await inTransaction((tx) => spendPipetz(tx, line(60)));
    expect(await wallet()).toEqual([40, 100, 60]);
    await inTransaction((tx) => refundPipetz(tx, line(20)));
    expect(await wallet()).toEqual([60, 100, 60]);
    await inTransaction((tx) => refundPipetz(tx, { ...line(40), undoSpending: true }));
    expect(await wallet()).toEqual([100, 100, 20]);
    await inTransaction((tx) => adjustPipetz(tx, line(-30)));
    expect(await wallet()).toEqual([70, 100, 50]);
    expect(await statement()).toEqual([-60, -30, 20, 40, 100]);
  });

  it("refuses a charge above the balance, without a wallet or with an invalid amount", async () => {
    await expect(inTransaction((tx) => spendPipetz(tx, line(1, "bia")))).rejects.toThrow("saldo_insuficiente");
    await inTransaction((tx) => adjustPipetz(tx, line(10)));
    await expect(inTransaction((tx) => spendPipetz(tx, line(11)))).rejects.toThrow("saldo_insuficiente");
    for (const amount of [-5, 1.5, Number.NaN])
      await expect(inTransaction((tx) => spendPipetz(tx, line(amount)))).rejects.toThrow("invalid_pipetz_amount");
    expect(await wallet()).toEqual([10, 10, 0]);
    expect(await statement()).toEqual([10]);
  });

  it("changes nothing when the statement line cannot be saved", async () => {
    await inTransaction((tx) => adjustPipetz(tx, { ...line(10), externalEventId: "evento" }));
    await expect(inTransaction((tx) => adjustPipetz(tx, { ...line(5), externalEventId: "evento" }))).rejects.toThrow();
    expect(await wallet()).toEqual([10, 10, 0]);
  });

  it.each([true, false])("moves balance, totals and statement to another identity (it had a wallet: %s)", async (hadWallet) => {
    await inTransaction((tx) => adjustPipetz(tx, line(100)));
    await inTransaction((tx) => spendPipetz(tx, line(30)));
    if (hadWallet) await inTransaction((tx) => adjustPipetz(tx, line(5, "bia")));
    await inTransaction((tx) => movePipetzWallet(tx, "ana", "bia"));
    expect(await wallet("ana")).toEqual([0, 0, 0]);
    expect(await wallet("bia")).toEqual(hadWallet ? [75, 105, 30] : [70, 100, 30]);
    expect(await statement("ana")).toEqual([]);
    expect(await statement("bia")).toEqual(hadWallet ? [-30, 5, 100] : [-30, 100]);
    await inTransaction((tx) => deletePipetzWallet(tx, "ana"));
    expect(await wallet("ana")).toBeUndefined();
  });

  it("keeps a wallet moved to itself", async () => {
    await inTransaction((tx) => adjustPipetz(tx, line(10)));
    await inTransaction((tx) => movePipetzWallet(tx, "ana", "ana"));
    expect(await wallet()).toEqual([10, 10, 0]);
  });
});

it("is the only file of the application that writes balances and statements", () => {
  const root = path.resolve(__dirname, "../..");
  const writes = /\.(insert|update|delete)\(\s*(viewerBalances|pointLedger)\b|(insert\s+into|update|delete\s+from)\s+"?(viewer_balances|point_ledger)\b/i;
  const writers = readdirSync(root, { recursive: true, encoding: "utf8" })
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file) && !file.startsWith("test-support/"))
    .filter((file) => writes.test(readFileSync(path.join(root, file), "utf8")));
  expect(writers).toEqual(["lib/db/pipetz-wallet.ts"]);
});
