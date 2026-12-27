import { randomUUID } from "node:crypto";

import { and, eq, gte, inArray, sql } from "drizzle-orm";

import type { getDb } from "@/lib/db/client";
import { pointLedger, viewerBalances } from "@/lib/db/schema";

/**
 * The only place that writes Ludylops balances (`viewer_balances`) and their statement (`point_ledger`).
 *
 * Every movement takes a transaction, so the balance and its statement line are saved together or not at all.
 * `pipetz-wallet.test.ts` fails when another file writes to either table.
 */
export type PipetzTx = Parameters<Parameters<NonNullable<ReturnType<typeof getDb>>["transaction"]>[0]>[0];

type StatementLine = {
  viewerId: string;
  kind: string;
  source: string;
  metadata: Record<string, unknown>;
  externalEventId?: string | null;
  /** When it happened, if not now. */
  createdAt?: Date;
  creatorId?: string;
};

type BalanceChange = Partial<Omit<typeof viewerBalances.$inferInsert, "viewerId">> | Record<string, unknown>;

// A negative "charge" would hand pipetz out. Zero is allowed: an item can be free.
function assertCharge(amount: number) {
  if (!Number.isInteger(amount) || amount < 0) throw new Error("invalid_pipetz_amount");
}

async function writeLine(tx: PipetzTx, line: StatementLine, amount: number) {
  await tx.insert(pointLedger).values({
    id: randomUUID(),
    creatorId: line.creatorId,
    viewerId: line.viewerId,
    kind: line.kind,
    amount,
    source: line.source,
    externalEventId: line.externalEventId ?? null,
    metadata: line.metadata,
    createdAt: line.createdAt,
  });
}

/** Changes the balance, opening the wallet first for someone who does not have one yet. */
async function changeBalance(tx: PipetzTx, viewerId: string, change: BalanceChange) {
  const update = () => tx.update(viewerBalances).set({ ...change, lastSyncedAt: new Date() })
    .where(eq(viewerBalances.viewerId, viewerId)).returning({ viewerId: viewerBalances.viewerId });
  if ((await update()).length) return;
  await openPipetzWallet(tx, viewerId);
  if (!(await update()).length) throw new Error("pipetz_wallet_unavailable");
}

/** Starts a wallet at zero. Does nothing when the viewer already has one. */
export async function openPipetzWallet(tx: Pick<PipetzTx, "insert">, viewerId: string) {
  await tx.insert(viewerBalances).values({
    viewerId, currentBalance: 0, lifetimeEarned: 0, lifetimeSpent: 0, lastSyncedAt: new Date(),
  }).onConflictDoNothing({ target: viewerBalances.viewerId });
}

/** Makes other movements of this viewer wait until the transaction ends. */
export async function lockPipetzWallet(tx: PipetzTx, viewerId: string) {
  await tx.select({ viewerId: viewerBalances.viewerId }).from(viewerBalances)
    .where(eq(viewerBalances.viewerId, viewerId)).for("update");
}

/** Charges the viewer. Throws `saldo_insuficiente`, undoing the transaction, when the balance does not cover it. */
export async function spendPipetz(tx: PipetzTx, line: StatementLine & { amount: number }) {
  assertCharge(line.amount);
  const debited = await tx.update(viewerBalances).set({
    currentBalance: sql`${viewerBalances.currentBalance} - ${line.amount}`,
    lifetimeSpent: sql`${viewerBalances.lifetimeSpent} + ${line.amount}`,
    lastSyncedAt: new Date(),
  }).where(and(eq(viewerBalances.viewerId, line.viewerId), gte(viewerBalances.currentBalance, line.amount)))
    .returning({ viewerId: viewerBalances.viewerId });
  if (!debited.length) throw new Error("saldo_insuficiente");
  await writeLine(tx, line, -line.amount);
}

/**
 * Adds pipetz the viewer earned, or removes them when the amount is negative.
 * Unlike `spendPipetz`, a removal does not check the balance: it is a decision of the streamer.
 */
export async function adjustPipetz(tx: PipetzTx, line: StatementLine & { amount: number }) {
  const { amount } = line;
  await changeBalance(tx, line.viewerId, {
    currentBalance: sql`${viewerBalances.currentBalance} + ${amount}`,
    ...(amount > 0 ? { lifetimeEarned: sql`${viewerBalances.lifetimeEarned} + ${amount}` } : {}),
    ...(amount < 0 ? { lifetimeSpent: sql`${viewerBalances.lifetimeSpent} + ${-amount}` } : {}),
  });
  await writeLine(tx, line, amount);
}

/**
 * Gives back pipetz spent earlier, without counting them as earned.
 * `undoSpending` also takes them out of the total spent; bets and redemptions keep that total.
 */
export async function refundPipetz(tx: PipetzTx, line: StatementLine & { amount: number; undoSpending?: boolean }) {
  await changeBalance(tx, line.viewerId, {
    currentBalance: sql`${viewerBalances.currentBalance} + ${line.amount}`,
    ...(line.undoSpending ? { lifetimeSpent: sql`greatest(${viewerBalances.lifetimeSpent} - ${line.amount}, 0)` } : {}),
  });
  await writeLine(tx, line, line.amount);
}

/**
 * Moves the whole wallet, balance and statement, to another identity of the same person.
 * Both wallets stay locked meanwhile, so a movement happening at the same moment is not lost.
 * The source keeps an empty wallet; use `deletePipetzWallet` when the identity is going away.
 */
export async function movePipetzWallet(tx: PipetzTx, sourceViewerId: string, targetViewerId: string) {
  if (sourceViewerId === targetViewerId) return;
  const wallets = await tx.select().from(viewerBalances)
    .where(inArray(viewerBalances.viewerId, [sourceViewerId, targetViewerId]))
    .orderBy(viewerBalances.viewerId).for("update");
  const source = wallets.find((wallet) => wallet.viewerId === sourceViewerId);
  const target = wallets.find((wallet) => wallet.viewerId === targetViewerId);

  if (source) {
    if (!target) await openPipetzWallet(tx, targetViewerId);
    await tx.update(viewerBalances).set({
      currentBalance: sql`${viewerBalances.currentBalance} + ${source.currentBalance}`,
      lifetimeEarned: sql`${viewerBalances.lifetimeEarned} + ${source.lifetimeEarned}`,
      lifetimeSpent: sql`${viewerBalances.lifetimeSpent} + ${source.lifetimeSpent}`,
      lastSyncedAt: target && target.lastSyncedAt > source.lastSyncedAt ? target.lastSyncedAt : source.lastSyncedAt,
    }).where(eq(viewerBalances.viewerId, targetViewerId));
    await tx.update(viewerBalances).set({ currentBalance: 0, lifetimeEarned: 0, lifetimeSpent: 0, lastSyncedAt: new Date() })
      .where(eq(viewerBalances.viewerId, sourceViewerId));
  }
  await tx.update(pointLedger).set({ viewerId: targetViewerId }).where(eq(pointLedger.viewerId, sourceViewerId));
}

/** For an identity being removed, after its wallet was moved or found to be unused. */
export async function deletePipetzWallet(tx: PipetzTx, viewerId: string) {
  await tx.delete(viewerBalances).where(eq(viewerBalances.viewerId, viewerId));
}
