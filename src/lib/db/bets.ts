import { DEFAULT_CREATOR_ID } from "@/lib/creators/defaults";
import { randomUUID } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import {
  calculateHouseBetEntries,
  calculateBetPayouts,
  evaluateBetLifecycleAction,
  evaluateBetPlacement,
  shouldRefundBetOnResolve,
} from "@/lib/bets/service";
import { getDb } from "@/lib/db/client";
import { adjustPipetz, openPipetzWallet, refundPipetz, spendPipetz } from "@/lib/db/pipetz-wallet";
import { betEntries, betOptions, bets, users } from "@/lib/db/schema";
import { isDemoMode } from "@/lib/env";
import type {
  BetEntryRecord,
  BetOptionMode,
  BetOptionRecord,
  BetRecord,
  BetWithOptionsRecord,
  BetViewerPositionRecord,
  ViewerRecord,
} from "@/lib/types";
import { slugify } from "@/lib/utils";
import { createLedgerEntry, getBalance, getDemoStore } from "@/lib/db/demo-store";
import {
  ensureViewerFromStreamerbotIdentity,
  getViewerPoints,
  resolveUnifiedViewerForLinkedChannel,
  withViewerById,
} from "@/lib/db/viewers";

/** Ludylops' bets: opening, placing, closing, paying and refunding. Community bets live in `lib/creators/bets`. */

function buildHouseViewerId(optionId: string) {
  return `house_${optionId}`.slice(0, 64);
}

function buildHouseViewerForOption(option: BetOptionRecord): ViewerRecord {
  return {
    id: buildHouseViewerId(option.id),
    googleUserId: null,
    email: null,
    youtubeChannelId: `house:${option.id}`.slice(0, 128),
    youtubeDisplayName: "Casa Pipetz",
    youtubeHandle: null,
    avatarUrl: null,
    isLinked: false,
    excludeFromRanking: true,
    createdAt: new Date().toISOString(),
  };
}

function compactBetOptionLabel(value: string) {
  return value.trim().replace(/\s+/g, " ");
}

function normalizedBetOptionLabel(value: string) {
  const compacted = compactBetOptionLabel(value);
  return slugify(compacted) || compacted.toLocaleLowerCase("pt-BR");
}

function findBetOptionByLabel(options: BetOptionRecord[], label: string) {
  const normalized = normalizedBetOptionLabel(label);
  if (!normalized) {
    return null;
  }

  return (
    options.find((option) => normalizedBetOptionLabel(option.label) === normalized) ?? null
  );
}

function resolveBetOptionForPlacement(input: {
  bet: Pick<BetRecord, "id" | "optionMode">;
  options: BetOptionRecord[];
  optionId?: string | null;
  optionLabel?: string | null;
}):
  | { kind: "existing"; option: BetOptionRecord }
  | { kind: "create"; label: string; sortOrder: number } {
  if (input.optionId) {
    const option = input.options.find(
      (entry) => entry.id === input.optionId && entry.betId === input.bet.id,
    );
    if (option) {
      return { kind: "existing", option };
    }
  }

  const label = input.optionLabel ? compactBetOptionLabel(input.optionLabel) : "";

  if (input.bet.optionMode === "preset") {
    throw new Error("invalid_option");
  }

  if (!label || label.length > 255) {
    throw new Error("invalid_option");
  }

  const existingOption = findBetOptionByLabel(input.options, label);
  if (existingOption) {
    return { kind: "existing", option: existingOption };
  }

  const sortOrder =
    input.options.reduce((max, option) => Math.max(max, option.sortOrder), -1) + 1;
  return { kind: "create", label, sortOrder };
}

function serializeBet(row: typeof bets.$inferSelect): BetRecord {
  return {
    id: row.id,
    question: row.question,
    optionMode: (row.optionMode as BetOptionMode | undefined) ?? "preset",
    status: row.status as BetRecord["status"],
    openedAt: row.openedAt?.toISOString() ?? null,
    closesAt: row.closesAt.toISOString(),
    lockedAt: row.lockedAt?.toISOString() ?? null,
    resolvedAt: row.resolvedAt?.toISOString() ?? null,
    cancelledAt: row.cancelledAt?.toISOString() ?? null,
    winningOptionId: row.winningOptionId,
    createdAt: row.createdAt.toISOString(),
  };
}

function serializeBetOption(row: typeof betOptions.$inferSelect): BetOptionRecord {
  return {
    id: row.id,
    betId: row.betId,
    label: row.label,
    sortOrder: row.sortOrder,
    poolAmount: row.poolAmount,
  };
}

function serializeBetEntry(row: typeof betEntries.$inferSelect): BetEntryRecord {
  return {
    id: row.id,
    betId: row.betId,
    optionId: row.optionId,
    viewerId: row.viewerId,
    amount: row.amount,
    isHouseEntry: row.isHouseEntry,
    payoutAmount: row.payoutAmount,
    settledAt: row.settledAt?.toISOString() ?? null,
    refundedAt: row.refundedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

function buildViewerPosition(
  bet: BetRecord,
  entry: BetEntryRecord | null,
): BetViewerPositionRecord | null {
  if (!entry) {
    return null;
  }

  return {
    amount: entry.amount,
    optionId: entry.optionId,
    payoutAmount: entry.payoutAmount,
    refundedAt: entry.refundedAt,
    settledAt: entry.settledAt,
    isWinner:
      bet.status === "resolved" && bet.winningOptionId
        ? bet.winningOptionId === entry.optionId
        : null,
  };
}

function buildBetWithOptions(params: {
  bet: BetRecord;
  options: BetOptionRecord[];
  viewerEntry?: BetEntryRecord | null;
  entries?: BetEntryRecord[];
}): BetWithOptionsRecord {
  const options = [...params.options].sort((a, b) => a.sortOrder - b.sortOrder);
  const entries = params.entries ?? [];
  const winningPool = params.bet.winningOptionId
    ? entries
        .filter((entry) => entry.optionId === params.bet.winningOptionId)
        .reduce((sum, entry) => sum + entry.amount, 0)
    : 0;
  const totalStake = entries.reduce((sum, entry) => sum + entry.amount, 0);

  return {
    ...params.bet,
    totalPool: options.reduce((sum, option) => sum + option.poolAmount, 0),
    options,
    viewerPosition: buildViewerPosition(params.bet, params.viewerEntry ?? null),
    adminSummary:
      params.entries === undefined
        ? undefined
        : {
            entryCount: entries.length,
            participantCount: new Set(entries.map((entry) => entry.viewerId)).size,
            settledCount: entries.filter((entry) => entry.settledAt).length,
            refundedCount: entries.filter((entry) => entry.refundedAt).length,
            totalStake,
            totalPayout: entries.reduce((sum, entry) => sum + (entry.payoutAmount ?? 0), 0),
            totalRefunded: entries
              .filter((entry) => entry.refundedAt)
              .reduce((sum, entry) => sum + entry.amount, 0),
            winningPool,
            losingPool: params.bet.winningOptionId ? totalStake - winningPool : 0,
            lastEntryAt:
              entries
                .map((entry) => entry.createdAt)
                .sort((a, b) => b.localeCompare(a))[0] ?? null,
          },
  };
}

function resolveChatTargetBet(input: {
  bets: BetWithOptionsRecord[];
  betId?: string | null;
  now?: Date;
}) {
  if (input.betId) {
    const targetBet = input.bets.find((bet) => bet.id === input.betId);
    if (!targetBet) {
      throw new Error("Aposta nao encontrada.");
    }

    return targetBet;
  }

  const nowMs = (input.now ?? new Date()).getTime();
  const openBets = input.bets.filter(
    (bet) => bet.status === "open" && new Date(bet.closesAt).getTime() > nowMs,
  );

  if (openBets.length === 0) {
    throw new Error("Aposta nao encontrada.");
  }

  if (openBets.length > 1) {
    throw new Error("multiple_open_bets");
  }

  return openBets[0];
}

function resolveChatBetOption(input: {
  bet: BetWithOptionsRecord;
  optionId?: string | null;
  optionIndex?: number | null;
  optionLabel?: string | null;
}) {
  if (input.optionId) {
    const option = input.bet.options.find((entry) => entry.id === input.optionId);
    if (option) {
      return option;
    }
  }

  const parsedLabelIndex =
    input.optionLabel && /^\d+$/.test(input.optionLabel.trim())
      ? Number.parseInt(input.optionLabel.trim(), 10)
      : null;
  const optionIndex = Number.isInteger(input.optionIndex) ? input.optionIndex : parsedLabelIndex;
  if (typeof optionIndex === "number" && optionIndex >= 1) {
    const option = input.bet.options[optionIndex - 1];
    if (option) {
      return option;
    }
  }

  const normalizedLabel = input.optionLabel ? slugify(input.optionLabel) : "";
  if (normalizedLabel) {
    const option = input.bet.options.find((entry) => slugify(entry.label) === normalizedLabel);
    if (option) {
      return option;
    }
    if (input.bet.optionMode === "freeform") {
      return null;
    }
  }

  throw new Error("invalid_option");
}

function listDemoBets(viewer: ViewerRecord | null) {
  const store = getDemoStore();
  return store.bets
    .map((bet) =>
      buildBetWithOptions({
        bet,
        options: store.betOptions.filter((option) => option.betId === bet.id),
        viewerEntry: viewer
          ? store.betEntries.find((entry) => entry.betId === bet.id && entry.viewerId === viewer.id) ?? null
          : null,
      }),
    )
    .sort((a, b) => +new Date(b.createdAt) - +new Date(a.createdAt));
}

function isMissingBetSchemaError(error: unknown) {
  const tableNames = [
    '"bets"',
    '"bet_options"',
    '"bet_entries"',
    '"option_mode"',
    "bets",
    "bet_options",
    "bet_entries",
    "option_mode",
  ];
  const queue: unknown[] = [error];
  const visited = new Set<unknown>();

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || visited.has(current)) {
      continue;
    }
    visited.add(current);

    const message =
      current instanceof Error ? current.message : typeof current === "string" ? current : "";
    const normalized = message.toLowerCase();
    const mentionsBetTables = tableNames.some((tableName) => normalized.includes(tableName));
    if (
      mentionsBetTables &&
      (normalized.includes("does not exist") ||
        normalized.includes("column") ||
        normalized.includes("relation") ||
        normalized.includes("table") ||
        normalized.includes("failed query"))
    ) {
      return true;
    }

    if (typeof current === "object" && current && "cause" in current) {
      queue.push((current as { cause?: unknown }).cause);
    }
  }

  return false;
}

export async function listBets(viewerId?: string | null) {
  const viewer = viewerId ? await withViewerById(viewerId) : null;
  const db = getDb();

  if (isDemoMode || !db) {
    return listDemoBets(viewer);
  }

  let betRows: Array<typeof bets.$inferSelect>;
  let optionRows: Array<typeof betOptions.$inferSelect>;
  let entryRows: Array<typeof betEntries.$inferSelect>;

  try {
    [betRows, optionRows, entryRows] = await Promise.all([
      // Community bets live in the same tables; the legacy flow only ever sees Ludylops'.
      db.select().from(bets).where(eq(bets.creatorId, DEFAULT_CREATOR_ID)).orderBy(desc(bets.createdAt)),
      db.select().from(betOptions).where(eq(betOptions.creatorId, DEFAULT_CREATOR_ID)),
      viewer ? db.select().from(betEntries).where(and(eq(betEntries.creatorId, DEFAULT_CREATOR_ID), eq(betEntries.viewerId, viewer.id))) : Promise.resolve([]),
    ]);
  } catch (error) {
    if (isMissingBetSchemaError(error)) {
      return listDemoBets(viewer);
    }
    throw error;
  }

  const options = optionRows.map(serializeBetOption);
  const entries = entryRows.map(serializeBetEntry);

  return betRows.map((row) =>
    buildBetWithOptions({
      bet: serializeBet(row),
      options: options.filter((option) => option.betId === row.id),
      viewerEntry: viewer ? entries.find((entry) => entry.betId === row.id && entry.viewerId === viewer.id) ?? null : null,
    }),
  );
}

export async function listAdminBets() {
  const db = getDb();

  if (isDemoMode || !db) {
    const store = getDemoStore();
    return listDemoBets(null).map((bet) =>
      buildBetWithOptions({
        bet,
        options: bet.options,
        viewerEntry: null,
        entries: store.betEntries.filter((entry) => entry.betId === bet.id),
      }),
    );
  }

  try {
    const [betRows, optionRows, entryRows] = await Promise.all([
      db.select().from(bets).where(eq(bets.creatorId, DEFAULT_CREATOR_ID)).orderBy(desc(bets.createdAt)),
      db.select().from(betOptions).where(eq(betOptions.creatorId, DEFAULT_CREATOR_ID)),
      db.select().from(betEntries).where(eq(betEntries.creatorId, DEFAULT_CREATOR_ID)),
    ]);

    const options = optionRows.map(serializeBetOption);
    const entries = entryRows.map(serializeBetEntry);

    return betRows.map((row) => {
      const bet = serializeBet(row);
      return buildBetWithOptions({
        bet,
        options: options.filter((option) => option.betId === bet.id),
        viewerEntry: null,
        entries: entries.filter((entry) => entry.betId === bet.id),
      });
    });
  } catch (error) {
    if (isMissingBetSchemaError(error)) {
      const store = getDemoStore();
      return listDemoBets(null).map((bet) =>
        buildBetWithOptions({
          bet,
          options: bet.options,
          viewerEntry: null,
          entries: store.betEntries.filter((entry) => entry.betId === bet.id),
        }),
      );
    }
    throw error;
  }
}

export async function createBet(input: {
  question: string;
  closesAt: string;
  options: string[];
  optionMode?: BetOptionMode;
  startOpen?: boolean;
}) {
  const createdAt = new Date().toISOString();
  const optionMode = input.optionMode ?? "preset";
  const bet: BetRecord = {
    id: randomUUID(),
    question: input.question,
    optionMode,
    status: input.startOpen === false ? "draft" : "open",
    openedAt: input.startOpen === false ? null : createdAt,
    closesAt: input.closesAt,
    lockedAt: null,
    resolvedAt: null,
    cancelledAt: null,
    winningOptionId: null,
    createdAt,
  };
  const optionLabels = optionMode === "freeform" ? [] : input.options;
  const options = optionLabels.map((label, index) => ({
    id: randomUUID(),
    betId: bet.id,
    label,
    sortOrder: index,
    poolAmount: 0,
  }));

  const db = getDb();
  if (isDemoMode || !db) {
    const store = getDemoStore();
    store.bets.unshift(bet);
    store.betOptions.push(...options);
    return buildBetWithOptions({ bet, options, viewerEntry: null });
  }

  await db.transaction(async (tx) => {
    await tx.insert(bets).values({
      id: bet.id,
      creatorId: DEFAULT_CREATOR_ID,
      question: bet.question,
      optionMode: bet.optionMode,
      status: bet.status,
      openedAt: bet.openedAt ? new Date(bet.openedAt) : null,
      closesAt: new Date(bet.closesAt),
      lockedAt: null,
      resolvedAt: null,
      cancelledAt: null,
      winningOptionId: null,
      createdAt: new Date(bet.createdAt),
    });

    if (options.length > 0) {
      await tx.insert(betOptions).values(
        options.map((option) => ({
          id: option.id,
          betId: option.betId,
          label: option.label,
          sortOrder: option.sortOrder,
          poolAmount: option.poolAmount,
        })),
      );
    }
  });

  return buildBetWithOptions({ bet, options, viewerEntry: null });
}

async function placeBetForViewer(input: {
  viewer: ViewerRecord;
  betId: string;
  optionId?: string | null;
  optionLabel?: string | null;
  amount: number;
  source: string;
  requireLinkedViewer: boolean;
}): Promise<{ entry: BetEntryRecord; option: BetOptionRecord }> {
  const dashboard = await getViewerPoints(input.viewer.id);
  if (!dashboard) {
    throw new Error("Viewer not found.");
  }
  if (input.requireLinkedViewer && !dashboard.viewer.isLinked) {
    throw new Error("Conta ainda nao vinculada ao chat.");
  }

  const existingBets = await listBets(input.viewer.id);
  const existingBet = existingBets.find((bet) => bet.id === input.betId);
  if (!existingBet) {
    throw new Error("Aposta nao encontrada.");
  }

  const existingEntry = existingBet.viewerPosition
    ? {
        id: "viewer-position",
        betId: input.betId,
        optionId: existingBet.viewerPosition.optionId,
        viewerId: dashboard.viewer.id,
        amount: existingBet.viewerPosition.amount,
        payoutAmount: existingBet.viewerPosition.payoutAmount,
        settledAt: existingBet.viewerPosition.settledAt,
        refundedAt: existingBet.viewerPosition.refundedAt,
        createdAt: existingBet.createdAt,
      }
    : null;

  const validation = evaluateBetPlacement({
    bet: existingBet,
    amount: input.amount,
    optionId: input.optionId,
    optionLabel: input.optionLabel,
    balance: dashboard.balance.currentBalance,
    existingEntry,
  });
  if (!validation.canPlace) {
    throw new Error(validation.reason);
  }

  const db = getDb();
  if (isDemoMode || !db) {
    const store = getDemoStore();
    const bet = store.bets.find((entry) => entry.id === input.betId);
    if (!bet) {
      throw new Error("Aposta nao encontrada.");
    }

    const options = store.betOptions.filter((entry) => entry.betId === input.betId);
    const existingStoredEntry = store.betEntries.find(
      (entry) => entry.betId === input.betId && entry.viewerId === dashboard.viewer.id,
    );
    const optionResolution = resolveBetOptionForPlacement({
      bet,
      options,
      optionId: input.optionId,
      optionLabel: input.optionLabel,
    });
    let option: BetOptionRecord;
    if (optionResolution.kind === "existing") {
      option = optionResolution.option;
    } else {
      if (existingStoredEntry) {
        throw new Error("aposta_ja_registrada");
      }
      option = {
        id: randomUUID(),
        betId: bet.id,
        label: optionResolution.label,
        sortOrder: optionResolution.sortOrder,
        poolAmount: 0,
      };
      store.betOptions.push(option);
    }

    if (existingStoredEntry && existingStoredEntry.optionId !== option.id) {
      throw new Error("aposta_ja_registrada");
    }

    const balance = getBalance(store, dashboard.viewer.id);
    if (balance.currentBalance < input.amount) {
      throw new Error("saldo_insuficiente");
    }

    balance.currentBalance -= input.amount;
    balance.lifetimeSpent += input.amount;
    balance.lastSyncedAt = new Date().toISOString();
    option.poolAmount += input.amount;
    const createdEntry: BetEntryRecord = {
      id: randomUUID(),
      betId: input.betId,
      optionId: option.id,
      viewerId: dashboard.viewer.id,
      amount: input.amount,
      isHouseEntry: false,
      payoutAmount: null,
      settledAt: null,
      refundedAt: null,
      createdAt: new Date().toISOString(),
    };
    const persistedEntry = existingStoredEntry
      ? { ...existingStoredEntry, amount: existingStoredEntry.amount + input.amount }
      : createdEntry;
    if (existingStoredEntry) {
      existingStoredEntry.amount = persistedEntry.amount;
    } else {
      store.betEntries.unshift(createdEntry);
    }
    createLedgerEntry(store, {
      viewerId: dashboard.viewer.id,
      kind: "bet_debit",
      amount: -input.amount,
      source: input.source,
      externalEventId: null,
      metadata: { betId: input.betId, optionId: option.id },
    });
    return { entry: { ...persistedEntry }, option: { ...option } };
  }

  let persistedEntry: BetEntryRecord | null = null;
  let persistedOption: BetOptionRecord | null = null;
  await db.transaction(async (tx) => {
    const [betRow, optionRows, storedEntry] = await Promise.all([
      // Locked so the bet cannot close or pay out while this entry is being written.
      // Pinning the bet pins its options and entries: every later step is keyed by this bet.
      tx.select().from(bets).where(and(eq(bets.creatorId, DEFAULT_CREATOR_ID), eq(bets.id, input.betId))).limit(1).for("update").then((rows) => rows[0] ?? null),
      tx.select().from(betOptions).where(eq(betOptions.betId, input.betId)),
      tx
        .select()
        .from(betEntries)
        .where(and(eq(betEntries.betId, input.betId), eq(betEntries.viewerId, dashboard.viewer.id)))
        .limit(1)
        .then((rows) => rows[0] ?? null),
    ]);

    if (!betRow) {
      throw new Error("Aposta nao encontrada.");
    }
    if (betRow.status !== "open") {
      throw new Error("bet_not_open");
    }
    if (betRow.closesAt.getTime() <= Date.now()) {
      throw new Error("bet_closed");
    }

    const currentBet = serializeBet(betRow);
    const serializedOptions = optionRows.map(serializeBetOption);
    const optionResolution = resolveBetOptionForPlacement({
      bet: currentBet,
      options: serializedOptions,
      optionId: input.optionId,
      optionLabel: input.optionLabel,
    });

    if (storedEntry && optionResolution.kind === "create") {
      throw new Error("aposta_ja_registrada");
    }
    if (
      storedEntry &&
      optionResolution.kind === "existing" &&
      storedEntry.optionId !== optionResolution.option.id
    ) {
      throw new Error("aposta_ja_registrada");
    }

    if (optionResolution.kind === "existing") {
      persistedOption = optionResolution.option;
    } else {
      const [insertedOption] = await tx
        .insert(betOptions)
        .values({
          id: randomUUID(),
          betId: input.betId,
          label: optionResolution.label,
          sortOrder: optionResolution.sortOrder,
          poolAmount: 0,
        })
        .returning();

      if (!insertedOption) {
        throw new Error("invalid_option");
      }

      persistedOption = serializeBetOption(insertedOption);
    }
    const resolvedOption = persistedOption;
    if (!resolvedOption) {
      throw new Error("invalid_option");
    }

    if (storedEntry) {
      const [updatedEntry] = await tx
        .update(betEntries)
        .set({
          amount: sql`${betEntries.amount} + ${input.amount}`,
        })
        .where(eq(betEntries.id, storedEntry.id))
        .returning();

      if (!updatedEntry) {
        throw new Error("aposta_ja_registrada");
      }

      persistedEntry = serializeBetEntry(updatedEntry);
    } else {
      const createdEntry: BetEntryRecord = {
        id: randomUUID(),
        betId: input.betId,
        optionId: resolvedOption.id,
        viewerId: dashboard.viewer.id,
        amount: input.amount,
        isHouseEntry: false,
        payoutAmount: null,
        settledAt: null,
        refundedAt: null,
        createdAt: new Date().toISOString(),
      };
      const insertedEntries = await tx
        .insert(betEntries)
        .values({
          id: createdEntry.id,
          betId: input.betId,
          optionId: resolvedOption.id,
          viewerId: dashboard.viewer.id,
          amount: input.amount,
          isHouseEntry: false,
          payoutAmount: null,
          settledAt: null,
          refundedAt: null,
          createdAt: new Date(createdEntry.createdAt),
        })
        .onConflictDoNothing({
          target: [betEntries.betId, betEntries.viewerId],
        })
        .returning({ id: betEntries.id });

      if (insertedEntries.length === 0) {
        const [conflictingEntry] = await tx
          .select()
          .from(betEntries)
          .where(and(eq(betEntries.betId, input.betId), eq(betEntries.viewerId, dashboard.viewer.id)))
          .limit(1);

        if (!conflictingEntry || conflictingEntry.optionId !== resolvedOption.id) {
          throw new Error("aposta_ja_registrada");
        }

        const [updatedEntry] = await tx
          .update(betEntries)
          .set({
            amount: sql`${betEntries.amount} + ${input.amount}`,
          })
          .where(eq(betEntries.id, conflictingEntry.id))
          .returning();

        if (!updatedEntry) {
          throw new Error("aposta_ja_registrada");
        }

        persistedEntry = serializeBetEntry(updatedEntry);
      } else {
        persistedEntry = createdEntry;
      }
    }

    await spendPipetz(tx, {
      viewerId: dashboard.viewer.id,
      kind: "bet_debit",
      amount: input.amount,
      source: input.source,
      metadata: { betId: input.betId, optionId: resolvedOption.id },
    });

    await tx
      .update(betOptions)
      .set({
        poolAmount: sql`${betOptions.poolAmount} + ${input.amount}`,
      })
      .where(eq(betOptions.id, resolvedOption.id));
  });

  if (!persistedEntry || !persistedOption) {
    throw new Error("Falha ao registrar aposta.");
  }

  return { entry: persistedEntry, option: persistedOption };
}

export async function placeBet({
  viewerId,
  betId,
  optionId,
  optionLabel,
  amount,
  source,
}: {
  viewerId: string;
  betId: string;
  optionId?: string | null;
  optionLabel?: string | null;
  amount: number;
  source: string;
}) {
  const viewer = await withViewerById(viewerId);
  if (!viewer) {
    throw new Error("Viewer not found.");
  }

  const result = await placeBetForViewer({
    viewer,
    betId,
    optionId,
    optionLabel,
    amount,
    source,
    requireLinkedViewer: true,
  });
  return result.entry;
}

export async function placeBetFromChatCommand(input: {
  viewerExternalId: string;
  youtubeDisplayName?: string | null;
  youtubeHandle?: string | null;
  betId?: string | null;
  optionId?: string | null;
  optionIndex?: number | null;
  optionLabel?: string | null;
  amount: number;
  source: string;
}) {
  const viewer = await ensureViewerFromStreamerbotIdentity({
    viewerExternalId: input.viewerExternalId,
    youtubeDisplayName: input.youtubeDisplayName,
    youtubeHandle: input.youtubeHandle,
  });
  const bets = await listBets();
  const bet = resolveChatTargetBet({
    bets,
    betId: input.betId,
  });
  const option = resolveChatBetOption({
    bet,
    optionId: input.optionId,
    optionIndex: input.optionIndex,
    optionLabel: input.optionLabel,
  });
  const unifiedViewer = await resolveUnifiedViewerForLinkedChannel(viewer);
  const result = await placeBetForViewer({
    viewer: unifiedViewer,
    betId: bet.id,
    optionId: option?.id ?? input.optionId ?? null,
    optionLabel: input.optionLabel ?? null,
    amount: input.amount,
    source: input.source,
    requireLinkedViewer: false,
  });

  return {
    entry: result.entry,
    viewer: unifiedViewer,
    bet,
    option: result.option,
  };
}

export async function lockBet(betId: string) {
  const db = getDb();

  if (isDemoMode || !db) {
    const store = getDemoStore();
    const bet = store.bets.find((entry) => entry.id === betId);
    if (!bet) {
      throw new Error("Aposta nao encontrada.");
    }
    const transition = evaluateBetLifecycleAction({ action: "lock", status: bet.status });
    if (!transition.canTransition) {
      throw new Error(transition.reason);
    }
    const options = store.betOptions.filter((option) => option.betId === betId);
    const existingEntries = store.betEntries.filter((entry) => entry.betId === betId);
    const houseEntries = calculateHouseBetEntries({
      options,
      existingEntries,
      optionMode: bet.optionMode,
    });
    for (const houseEntry of houseEntries) {
      const option = options.find((entry) => entry.id === houseEntry.optionId);
      if (!option) {
        continue;
      }
      const houseViewer = buildHouseViewerForOption(option);
      if (!store.viewers.some((viewer) => viewer.id === houseViewer.id)) {
        store.viewers.push(houseViewer);
      }
      getBalance(store, houseViewer.id);
      option.poolAmount += houseEntry.amount;
      store.betEntries.unshift({
        id: randomUUID(),
        betId,
        optionId: option.id,
        viewerId: houseViewer.id,
        amount: houseEntry.amount,
        isHouseEntry: true,
        payoutAmount: null,
        settledAt: null,
        refundedAt: null,
        createdAt: new Date().toISOString(),
      });
    }
    bet.status = "locked";
    bet.lockedAt = new Date().toISOString();
    return buildBetWithOptions({
      bet,
      options,
      viewerEntry: null,
      entries: store.betEntries.filter((entry) => entry.betId === betId),
    });
  }

  const lockedAt = new Date();
  let optionRows: Array<typeof betOptions.$inferSelect> = [];
  let entryRows: Array<typeof betEntries.$inferSelect> = [];

  const currentBet = await db.transaction(async (tx) => {
    const [betRow] = await tx.select().from(bets).where(and(eq(bets.creatorId, DEFAULT_CREATOR_ID), eq(bets.id, betId))).limit(1).for("update");
    if (!betRow) {
      throw new Error("Aposta nao encontrada.");
    }
    const currentBet = serializeBet(betRow);
    const transition = evaluateBetLifecycleAction({ action: "lock", status: currentBet.status });
    if (!transition.canTransition) {
      throw new Error(transition.reason);
    }

    optionRows = await tx.select().from(betOptions).where(eq(betOptions.betId, betId));
    entryRows = await tx.select().from(betEntries).where(eq(betEntries.betId, betId));
    const serializedOptions = optionRows.map(serializeBetOption);
    const houseEntries = calculateHouseBetEntries({
      options: serializedOptions,
      existingEntries: entryRows.map(serializeBetEntry),
      optionMode: currentBet.optionMode,
    });

    for (const houseEntry of houseEntries) {
      const option = serializedOptions.find((entry) => entry.id === houseEntry.optionId);
      if (!option) {
        continue;
      }
      const houseViewer = buildHouseViewerForOption(option);
      await tx
        .insert(users)
        .values({
          id: houseViewer.id,
          googleUserId: null,
          email: null,
          youtubeChannelId: houseViewer.youtubeChannelId,
          youtubeDisplayName: houseViewer.youtubeDisplayName,
          youtubeHandle: null,
          avatarUrl: null,
          isLinked: false,
          excludeFromRanking: true,
          createdAt: new Date(houseViewer.createdAt),
        })
        .onConflictDoNothing();
      await openPipetzWallet(tx, houseViewer.id);
      const [insertedEntry] = await tx
        .insert(betEntries)
        .values({
          id: randomUUID(),
          betId,
          optionId: option.id,
          viewerId: houseViewer.id,
          amount: houseEntry.amount,
          isHouseEntry: true,
          payoutAmount: null,
          settledAt: null,
          refundedAt: null,
          createdAt: lockedAt,
        })
        .onConflictDoNothing({
          target: [betEntries.betId, betEntries.viewerId],
        })
        .returning();

      if (insertedEntry) {
        await tx
          .update(betOptions)
          .set({ poolAmount: sql`${betOptions.poolAmount} + ${houseEntry.amount}` })
          .where(eq(betOptions.id, option.id));
      }
    }

    await tx
      .update(bets)
      .set({
        status: "locked",
        lockedAt,
      })
      .where(eq(bets.id, betId));

    optionRows = await tx.select().from(betOptions).where(eq(betOptions.betId, betId));
    entryRows = await tx.select().from(betEntries).where(eq(betEntries.betId, betId));
    return currentBet;
  });

  return buildBetWithOptions({
    bet: { ...currentBet, status: "locked", lockedAt: lockedAt.toISOString() },
    options: optionRows.map(serializeBetOption),
    viewerEntry: null,
    entries: entryRows.map(serializeBetEntry),
  });
}

export async function resolveBet({
  betId,
  winningOptionId,
}: {
  betId: string;
  winningOptionId: string;
}) {
  const db = getDb();

  if (isDemoMode || !db) {
    const store = getDemoStore();
    const bet = store.bets.find((entry) => entry.id === betId);
    if (!bet) {
      throw new Error("Aposta nao encontrada.");
    }
    const transition = evaluateBetLifecycleAction({ action: "resolve", status: bet.status });
    if (!transition.canTransition) {
      throw new Error(transition.reason);
    }
    const options = store.betOptions.filter((entry) => entry.betId === betId);
    if (!options.some((option) => option.id === winningOptionId)) {
      throw new Error("Opcao vencedora invalida.");
    }
    const entries = store.betEntries.filter((entry) => entry.betId === betId);
    const shouldRefundAll = shouldRefundBetOnResolve({ entries, winningOptionId });
    const payouts = calculateBetPayouts({ entries, options, winningOptionId });
    const resolvedAt = new Date().toISOString();

    bet.status = "resolved";
    bet.winningOptionId = winningOptionId;
    bet.lockedAt ??= new Date().toISOString();
    bet.resolvedAt = resolvedAt;

    for (const entry of entries) {
      if (shouldRefundAll) {
        entry.payoutAmount = null;
        entry.settledAt = null;
        entry.refundedAt = resolvedAt;

        const balance = getBalance(store, entry.viewerId);
        balance.currentBalance += entry.amount;
        balance.lastSyncedAt = resolvedAt;
        createLedgerEntry(store, {
          viewerId: entry.viewerId,
          kind: "bet_refund",
          amount: entry.amount,
          source: "admin",
          externalEventId: null,
          metadata: { betId, optionId: entry.optionId, winningOptionId },
        });
        continue;
      }

      const settled = payouts.find((candidate) => candidate.entryId === entry.id);
      entry.payoutAmount = settled?.payoutAmount ?? 0;
      entry.settledAt = resolvedAt;
      entry.refundedAt = null;
      if ((settled?.payoutAmount ?? 0) > 0) {
        const balance = getBalance(store, entry.viewerId);
        balance.currentBalance += settled!.payoutAmount;
        balance.lifetimeEarned += settled!.payoutAmount;
        balance.lastSyncedAt = resolvedAt;
        createLedgerEntry(store, {
          viewerId: entry.viewerId,
          kind: "bet_payout",
          amount: settled!.payoutAmount,
          source: "admin",
          externalEventId: null,
          metadata: { betId, optionId: entry.optionId },
        });
      }
    }

    return buildBetWithOptions({ bet, options, viewerEntry: null });
  }

  await db.transaction(async (tx) => {
    // Locked so that a second click waits here and then sees the bet already finished.
    const [betRow] = await tx.select().from(bets).where(and(eq(bets.creatorId, DEFAULT_CREATOR_ID), eq(bets.id, betId))).limit(1).for("update");
    if (!betRow) {
      throw new Error("Aposta nao encontrada.");
    }
    const currentBet = serializeBet(betRow);
    const transition = evaluateBetLifecycleAction({ action: "resolve", status: currentBet.status });
    if (!transition.canTransition) {
      throw new Error(transition.reason);
    }

    const optionRows = (await tx.select().from(betOptions).where(eq(betOptions.betId, betId))).map(serializeBetOption);
    if (!optionRows.some((option) => option.id === winningOptionId)) {
      throw new Error("Opcao vencedora invalida.");
    }

    const entryRows = (await tx.select().from(betEntries).where(eq(betEntries.betId, betId))).map(serializeBetEntry);
    const shouldRefundAll = shouldRefundBetOnResolve({ entries: entryRows, winningOptionId });
    const payouts = calculateBetPayouts({ entries: entryRows, options: optionRows, winningOptionId });
    const settledAt = new Date();

    await tx
      .update(bets)
      .set({
        status: "resolved",
        winningOptionId,
        lockedAt: betRow.lockedAt ?? settledAt,
        resolvedAt: settledAt,
      })
      .where(eq(bets.id, betId));

    for (const entry of entryRows) {
      if (shouldRefundAll) {
        await tx
          .update(betEntries)
          .set({
            payoutAmount: null,
            settledAt: null,
            refundedAt: settledAt,
          })
          .where(eq(betEntries.id, entry.id));

        await refundPipetz(tx, {
          viewerId: entry.viewerId,
          kind: "bet_refund",
          amount: entry.amount,
          source: "admin",
          metadata: { betId, optionId: entry.optionId, winningOptionId },
        });
        continue;
      }

      const payout = payouts.find((candidate) => candidate.entryId === entry.id)?.payoutAmount ?? 0;

      await tx
        .update(betEntries)
        .set({
          payoutAmount: payout,
          settledAt,
          refundedAt: null,
        })
        .where(eq(betEntries.id, entry.id));

      if (payout > 0) {
        await adjustPipetz(tx, {
          viewerId: entry.viewerId,
          kind: "bet_payout",
          amount: payout,
          source: "admin",
          metadata: { betId, optionId: entry.optionId },
        });
      }
    }
  });

  const resolvedBet = (await listBets()).find((bet) => bet.id === betId);
  if (!resolvedBet) {
    throw new Error("Aposta nao encontrada.");
  }
  return resolvedBet;
}

export async function cancelBet(betId: string) {
  const db = getDb();

  if (isDemoMode || !db) {
    const store = getDemoStore();
    const bet = store.bets.find((entry) => entry.id === betId);
    if (!bet) {
      throw new Error("Aposta nao encontrada.");
    }
    const transition = evaluateBetLifecycleAction({ action: "cancel", status: bet.status });
    if (!transition.canTransition) {
      throw new Error(transition.reason);
    }
    const entries = store.betEntries.filter((entry) => entry.betId === betId && !entry.refundedAt);
    bet.status = "cancelled";
    bet.cancelledAt = new Date().toISOString();

    for (const entry of entries) {
      entry.refundedAt = new Date().toISOString();
      const balance = getBalance(store, entry.viewerId);
      balance.currentBalance += entry.amount;
      balance.lastSyncedAt = new Date().toISOString();
      createLedgerEntry(store, {
        viewerId: entry.viewerId,
        kind: "bet_refund",
        amount: entry.amount,
        source: "admin",
        externalEventId: null,
        metadata: { betId, optionId: entry.optionId },
      });
    }

    return buildBetWithOptions({
      bet,
      options: store.betOptions.filter((option) => option.betId === betId),
      viewerEntry: null,
    });
  }

  await db.transaction(async (tx) => {
    // Locked so that a second click waits here and then sees the bet already finished.
    const [betRow] = await tx.select().from(bets).where(and(eq(bets.creatorId, DEFAULT_CREATOR_ID), eq(bets.id, betId))).limit(1).for("update");
    if (!betRow) {
      throw new Error("Aposta nao encontrada.");
    }
    const currentBet = serializeBet(betRow);
    const transition = evaluateBetLifecycleAction({ action: "cancel", status: currentBet.status });
    if (!transition.canTransition) {
      throw new Error(transition.reason);
    }

    const entryRows = (await tx.select().from(betEntries).where(eq(betEntries.betId, betId))).map(serializeBetEntry);
    const refundedAt = new Date();

    await tx
      .update(bets)
      .set({
        status: "cancelled",
        cancelledAt: refundedAt,
      })
      .where(eq(bets.id, betId));

    for (const entry of entryRows.filter((item) => !item.refundedAt)) {
      await tx
        .update(betEntries)
        .set({
          refundedAt,
        })
        .where(eq(betEntries.id, entry.id));

      await refundPipetz(tx, {
        viewerId: entry.viewerId,
        kind: "bet_refund",
        amount: entry.amount,
        source: "admin",
        metadata: { betId, optionId: entry.optionId },
      });
    }
  });

  const cancelledBet = (await listBets()).find((bet) => bet.id === betId);
  if (!cancelledBet) {
    throw new Error("Aposta nao encontrada.");
  }
  return cancelledBet;
}
