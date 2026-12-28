import { randomUUID } from "node:crypto";
import { eq, and, desc, lt } from "drizzle-orm";

import { getDb } from "@/lib/db/client";
import { openPipetzWallet, adjustPipetz } from "@/lib/db/pipetz-wallet";
import {
  googleAccounts,
  googleAccountViewers,
  users,
  viewerBalances,
  pointLedger,
  redemptions,
} from "@/lib/db/schema";
import { adminEmails, isDemoMode } from "@/lib/env";
import { normalizeYoutubeHandle } from "@/lib/youtube/identity";
import type {
  GoogleAccountRecord,
  GoogleAccountViewerRecord,
  ViewerRecord,
  LedgerEntryRecord,
  PipetzSpendingHistoryRecord,
  RedemptionRecord,
  ViewerBalanceRecord,
} from "@/lib/types";
import {
  getBalance,
  getDemoStore,
  getDemoViewerById,
  getDemoViewerByYoutubeChannelId,
  getDemoViewerGoogleAccountLink,
  createLedgerEntry,
} from "@/lib/db/demo-store";

/** Who a viewer is: finding and creating them, their pipetz balance, statement and place in the ranking. */

export function shouldExcludeFromRanking(email: string | null) {
  return !email || adminEmails.has(email.toLowerCase());
}

export function serializeViewer(row: typeof users.$inferSelect): ViewerRecord {
  return {
    id: row.id,
    googleUserId: row.googleUserId,
    email: row.email,
    youtubeChannelId: row.youtubeChannelId,
    youtubeDisplayName: row.youtubeDisplayName,
    youtubeHandle: row.youtubeHandle ?? null,
    avatarUrl: row.avatarUrl,
    isLinked: row.isLinked,
    excludeFromRanking: row.excludeFromRanking,
    createdAt: row.createdAt.toISOString(),
  };
}

export function serializeGoogleAccount(row: typeof googleAccounts.$inferSelect): GoogleAccountRecord {
  return {
    id: row.id,
    googleUserId: row.googleUserId,
    email: row.email,
    displayName: row.displayName,
    avatarUrl: row.avatarUrl,
    activeViewerId: row.activeViewerId,
    crossAccountProtectionState: row.crossAccountProtectionState as GoogleAccountRecord["crossAccountProtectionState"],
    crossAccountProtectionEvent: row.crossAccountProtectionEvent,
    crossAccountProtectionReason: row.crossAccountProtectionReason,
    crossAccountProtectionUpdatedAt: row.crossAccountProtectionUpdatedAt.toISOString(),
    sessionsRevokedAt: row.sessionsRevokedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

function serializeGoogleAccountViewer(row: typeof googleAccountViewers.$inferSelect): GoogleAccountViewerRecord {
  return {
    id: row.id,
    googleAccountId: row.googleAccountId,
    viewerId: row.viewerId,
    createdAt: row.createdAt.toISOString(),
  };
}

export function buildViewerRecord(input: {
  googleUserId: string | null;
  email: string | null;
  name: string | null;
  image: string | null;
  youtubeChannelId: string;
  youtubeDisplayName: string;
  youtubeHandle?: string | null;
  isLinked: boolean;
}) {
  return {
    id: randomUUID(),
    googleUserId: input.googleUserId,
    email: input.email,
    youtubeChannelId: input.youtubeChannelId,
    youtubeDisplayName: input.youtubeDisplayName,
    youtubeHandle: normalizeYoutubeHandle(input.youtubeHandle),
    avatarUrl: input.image,
    isLinked: input.isLinked,
    excludeFromRanking: shouldExcludeFromRanking(input.email),
    createdAt: new Date().toISOString(),
  } satisfies ViewerRecord;
}

export async function withGoogleAccountById(googleAccountId: string) {
  const db = getDb();

  if (isDemoMode || !db) {
    return getDemoStore().googleAccounts.find((entry) => entry.id === googleAccountId) ?? null;
  }

  const [account] = await db.select().from(googleAccounts).where(eq(googleAccounts.id, googleAccountId)).limit(1);
  return account ? serializeGoogleAccount(account) : null;
}

export async function withViewerById(viewerId: string) {
  const db = getDb();

  if (isDemoMode || !db) {
    return getDemoViewerById(getDemoStore(), viewerId);
  }

  const [viewer] = await db.select().from(users).where(eq(users.id, viewerId)).limit(1);
  return viewer ? serializeViewer(viewer) : null;
}

export async function withViewerByYoutubeChannelId(youtubeChannelId: string) {
  const db = getDb();

  if (isDemoMode || !db) {
    return getDemoViewerByYoutubeChannelId(getDemoStore(), youtubeChannelId);
  }

  const [viewer] = await db.select().from(users).where(eq(users.youtubeChannelId, youtubeChannelId)).limit(1);
  return viewer ? serializeViewer(viewer) : null;
}

export async function withGoogleAccountViewerLinkByViewerId(viewerId: string) {
  const db = getDb();

  if (isDemoMode || !db) {
    return getDemoViewerGoogleAccountLink(getDemoStore(), viewerId);
  }

  const [link] = await db
    .select()
    .from(googleAccountViewers)
    .where(eq(googleAccountViewers.viewerId, viewerId))
    .limit(1);
  return link ? serializeGoogleAccountViewer(link) : null;
}

export async function resolveUnifiedViewerForLinkedChannel(viewer: ViewerRecord) {
  if (!viewer.isLinked) {
    return viewer;
  }

  const ownerLink = await withGoogleAccountViewerLinkByViewerId(viewer.id);
  if (!ownerLink) {
    return viewer;
  }

  const googleAccount = await withGoogleAccountById(ownerLink.googleAccountId);
  if (!googleAccount?.activeViewerId || googleAccount.activeViewerId === viewer.id) {
    return viewer;
  }

  return (await withViewerById(googleAccount.activeViewerId)) ?? viewer;
}

/** Points-only projection: callers must not read redemption history just to show a balance. */
export async function getViewerPoints(viewerId: string) {
  const db = getDb();
  if (!isDemoMode && !db) throw new Error("database_unavailable");
  const viewer = await withViewerById(viewerId);
  if (!viewer) return null;
  if (!db) {
    const creditedViewer = await resolveUnifiedViewerForLinkedChannel(viewer);
    return { viewer, balance: getBalance(getDemoStore(), creditedViewer.id) };
  }
  const [balance] = await db.select().from(viewerBalances).where(eq(viewerBalances.viewerId, viewer.id)).limit(1);
  return {
    viewer,
    balance: {
      viewerId: viewer.id,
      currentBalance: balance?.currentBalance ?? 0,
      lifetimeEarned: balance?.lifetimeEarned ?? 0,
      lifetimeSpent: balance?.lifetimeSpent ?? 0,
      lastSyncedAt: balance?.lastSyncedAt.toISOString() ?? new Date().toISOString(),
    },
  };
}

export async function ensureViewerFromStreamerbotIdentity(input: {
  viewerExternalId: string;
  youtubeDisplayName?: string | null;
  youtubeHandle?: string | null;
  initializeBalance?: boolean;
}) {
  const youtubeDisplayName = input.youtubeDisplayName?.trim() || undefined;
  const youtubeHandle = normalizeYoutubeHandle(input.youtubeHandle);
  const db = getDb();

  if (isDemoMode || !db) {
    const store = getDemoStore();
    let viewer = getDemoViewerByYoutubeChannelId(store, input.viewerExternalId);

    if (!viewer) {
      viewer = buildViewerRecord({
        googleUserId: null,
        email: null,
        name: null,
        image: null,
        youtubeChannelId: input.viewerExternalId,
        youtubeDisplayName: youtubeDisplayName ?? input.viewerExternalId,
        youtubeHandle,
        isLinked: false,
      });
      store.viewers.push(viewer);
      if (input.initializeBalance !== false) getBalance(store, viewer.id);
      return viewer;
    }

    if (youtubeDisplayName) {
      viewer.youtubeDisplayName = youtubeDisplayName;
    }
    if (youtubeHandle) {
      viewer.youtubeHandle = youtubeHandle;
    }

    return viewer;
  }

  let viewer = await withViewerByYoutubeChannelId(input.viewerExternalId);
  if (!viewer) {
    viewer = buildViewerRecord({
      googleUserId: null,
      email: null,
      name: null,
      image: null,
      youtubeChannelId: input.viewerExternalId,
      youtubeDisplayName: youtubeDisplayName ?? input.viewerExternalId,
      youtubeHandle,
      isLinked: false,
    });

    await db.insert(users).values({
      id: viewer.id,
      googleUserId: viewer.googleUserId,
      email: viewer.email,
      youtubeChannelId: viewer.youtubeChannelId,
      youtubeDisplayName: viewer.youtubeDisplayName,
      youtubeHandle: viewer.youtubeHandle,
      avatarUrl: viewer.avatarUrl,
      isLinked: viewer.isLinked,
      excludeFromRanking: viewer.excludeFromRanking,
      createdAt: new Date(viewer.createdAt),
    });

    if (input.initializeBalance !== false) await openPipetzWallet(db, viewer.id);

    return viewer;
  }

  const shouldUpdateDisplayName = Boolean(
    youtubeDisplayName && viewer.youtubeDisplayName !== youtubeDisplayName,
  );
  const shouldUpdateHandle = Boolean(youtubeHandle && viewer.youtubeHandle !== youtubeHandle);
  if (shouldUpdateDisplayName || shouldUpdateHandle) {
    await db
      .update(users)
      .set({
        ...(shouldUpdateDisplayName ? { youtubeDisplayName } : {}),
        ...(shouldUpdateHandle ? { youtubeHandle } : {}),
      })
      .where(eq(users.id, viewer.id));

    viewer = {
      ...viewer,
      youtubeDisplayName: youtubeDisplayName ?? viewer.youtubeDisplayName,
      youtubeHandle: youtubeHandle ?? viewer.youtubeHandle,
    };
  }

  return viewer;
}

const spendingHistoryLabels: Partial<Record<LedgerEntryRecord["kind"], string>> = {
  redemption_debit: "Resgate",
  bet_debit: "Aposta",
  game_suggestion_creation: "Sugestão de jogo",
  game_suggestion_boost: "Boost em jogo",
  video_suggestion_creation: "Sugestão de vídeo",
  video_suggestion_boost: "Boost em vídeo",
  creator_suggestion_creation: "Indicação",
  creator_suggestion_boost: "Boost em indicação",
  quote_overlay_debit: "Quote no OBS",
  manual_adjustment: "Ajuste manual",
};

function metadataReferenceId(metadata: Record<string, unknown>) {
  const reference =
    metadata.redemptionId ??
    metadata.itemId ??
    metadata.betId ??
    metadata.optionId ??
    metadata.suggestionId ??
    metadata.queueId ??
    metadata.overlayId ??
    metadata.quoteNumber ??
    null;

  return reference === null || reference === undefined ? null : String(reference);
}

function serializeSpendingLedgerEntry(entry: LedgerEntryRecord): PipetzSpendingHistoryRecord {
  return {
    id: entry.id,
    viewerId: entry.viewerId,
    kind: entry.kind,
    label: spendingHistoryLabels[entry.kind] ?? "Gasto de pipetz",
    amount: Math.abs(entry.amount),
    source: entry.source,
    referenceId: metadataReferenceId(entry.metadata),
    metadata: entry.metadata,
    occurredAt: entry.createdAt,
  };
}

function serializeRedemptionSpendingHistory(entry: RedemptionRecord): PipetzSpendingHistoryRecord {
  return {
    id: `redemption:${entry.id}`,
    viewerId: entry.viewerId,
    kind: "redemption_purchase",
    label: "Resgate",
    amount: entry.costAtPurchase,
    source: entry.requestSource,
    referenceId: entry.catalogItemId,
    metadata: {
      redemptionId: entry.id,
      itemId: entry.catalogItemId,
      status: entry.status,
    },
    occurredAt: entry.queuedAt,
  };
}

function hasMatchingRedemptionDebit(redemption: RedemptionRecord, ledger: LedgerEntryRecord[]) {
  const queuedAt = new Date(redemption.queuedAt).getTime();

  return ledger.some((entry) => {
    if (entry.kind !== "redemption_debit" || Math.abs(entry.amount) !== redemption.costAtPurchase) {
      return false;
    }

    const itemId = entry.metadata.itemId;
    if (typeof itemId === "string" && itemId !== redemption.catalogItemId) {
      return false;
    }

    const createdAt = new Date(entry.createdAt).getTime();
    return Number.isFinite(createdAt) && Number.isFinite(queuedAt) && Math.abs(createdAt - queuedAt) <= 5 * 60 * 1000;
  });
}

function buildSpendingHistory(input: {
  redemptions: RedemptionRecord[];
  ledger: LedgerEntryRecord[];
}): PipetzSpendingHistoryRecord[] {
  const ledgerDebits = input.ledger.filter((entry) => entry.amount < 0);
  const redemptionFallbacks = input.redemptions.filter(
    (entry) => !hasMatchingRedemptionDebit(entry, ledgerDebits),
  );

  return [
    ...ledgerDebits.map(serializeSpendingLedgerEntry),
    ...redemptionFallbacks.map(serializeRedemptionSpendingHistory),
  ].sort((a, b) => +new Date(b.occurredAt) - +new Date(a.occurredAt));
}

export function serializeViewerBalance(row: typeof viewerBalances.$inferSelect): ViewerBalanceRecord {
  return {
    viewerId: row.viewerId,
    currentBalance: row.currentBalance,
    lifetimeEarned: row.lifetimeEarned,
    lifetimeSpent: row.lifetimeSpent,
    lastSyncedAt: row.lastSyncedAt.toISOString(),
  };
}

export async function getLeaderboard({ limit = 100 }: { limit?: number | null } = {}) {
  // Only authenticated admin callers may explicitly request the full list.
  if (limit !== null && (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)) {
    throw new Error("invalid_leaderboard_limit");
  }
  const db = getDb();

  if (isDemoMode || !db) {
    const store = getDemoStore();
    const entries = store.viewers
      .map((viewer) => ({
        viewer,
        balance: getBalance(store, viewer.id),
      }))
      .sort((a, b) => b.balance.currentBalance - a.balance.currentBalance);
    return limit === null ? entries : entries.slice(0, limit);
  }

  const query = db
    .select({
      id: users.id,
      youtubeChannelId: users.youtubeChannelId,
      youtubeDisplayName: users.youtubeDisplayName,
      youtubeHandle: users.youtubeHandle,
      avatarUrl: users.avatarUrl,
      currentBalance: viewerBalances.currentBalance,
      lifetimeEarned: viewerBalances.lifetimeEarned,
      lifetimeSpent: viewerBalances.lifetimeSpent,
      lastSyncedAt: viewerBalances.lastSyncedAt,
    })
    .from(users)
    .innerJoin(viewerBalances, eq(users.id, viewerBalances.viewerId))
    .where(eq(users.excludeFromRanking, false))
    .orderBy(desc(viewerBalances.currentBalance));

  return limit === null ? await query : await query.limit(limit);
}

export async function getViewerByYoutubeChannelId(youtubeChannelId: string) {
  const db = getDb();

  if (isDemoMode || !db) {
    const store = getDemoStore();
    const viewer = store.viewers.find((entry) => entry.youtubeChannelId === youtubeChannelId);
    if (!viewer) {
      return null;
    }
    const unifiedViewer = await resolveUnifiedViewerForLinkedChannel(viewer);

    return {
      viewer,
      balance: getBalance(store, unifiedViewer.id),
    };
  }

  const [row] = await db
    .select({
      id: users.id,
      youtubeChannelId: users.youtubeChannelId,
      youtubeDisplayName: users.youtubeDisplayName,
      youtubeHandle: users.youtubeHandle,
      avatarUrl: users.avatarUrl,
      currentBalance: viewerBalances.currentBalance,
      lifetimeEarned: viewerBalances.lifetimeEarned,
      lifetimeSpent: viewerBalances.lifetimeSpent,
      lastSyncedAt: viewerBalances.lastSyncedAt,
    })
    .from(users)
    .innerJoin(viewerBalances, eq(users.id, viewerBalances.viewerId))
    .where(eq(users.youtubeChannelId, youtubeChannelId))
    .limit(1);

  if (!row) {
    return null;
  }

  const channelViewer = await withViewerByYoutubeChannelId(youtubeChannelId);
  const unifiedViewer = channelViewer ? await resolveUnifiedViewerForLinkedChannel(channelViewer) : null;
  if (!unifiedViewer || unifiedViewer.id === row.id) {
    return row;
  }

  const unifiedDashboard = await getViewerPoints(unifiedViewer.id);
  return unifiedDashboard
    ? {
        ...row,
        currentBalance: unifiedDashboard.balance.currentBalance,
        lifetimeEarned: unifiedDashboard.balance.lifetimeEarned,
        lifetimeSpent: unifiedDashboard.balance.lifetimeSpent,
        lastSyncedAt: unifiedDashboard.balance.lastSyncedAt,
      }
    : row;
}

export async function getViewerDashboard(viewerId: string) {
  const viewer = await withViewerById(viewerId);
  if (!viewer) {
    return null;
  }

  const db = getDb();
  if (isDemoMode || !db) {
    const store = getDemoStore();
    const creditedViewer = await resolveUnifiedViewerForLinkedChannel(viewer);
    const balance = getBalance(store, creditedViewer.id);
    const redemptions = store.redemptions
      .filter((entry) => entry.viewerId === viewer.id)
      .sort((a, b) => +new Date(b.queuedAt) - +new Date(a.queuedAt));
    const ledger = store.ledger
      .filter((entry) => entry.viewerId === viewer.id)
      .sort((a, b) => +new Date(b.createdAt) - +new Date(a.createdAt));

    return {
      viewer,
      balance,
      redemptions,
      spendingHistory: buildSpendingHistory({ redemptions, ledger }),
    };
  }

  const [balance] = await db.select().from(viewerBalances).where(eq(viewerBalances.viewerId, viewer.id)).limit(1);
  const [redemptionRows, ledgerRows] = await Promise.all([
    db
      .select()
      .from(redemptions)
      .where(eq(redemptions.viewerId, viewer.id))
      .orderBy(desc(redemptions.queuedAt)),
    db
      .select()
      .from(pointLedger)
      .where(and(eq(pointLedger.viewerId, viewer.id), lt(pointLedger.amount, 0)))
      .orderBy(desc(pointLedger.createdAt)),
  ]);
  const serializedRedemptions = redemptionRows.map((entry) => ({
    ...entry,
    status: entry.status as RedemptionRecord["status"],
    claimedByBridgeId: entry.claimedByBridgeId,
    claimedAt: entry.claimedAt?.toISOString() ?? null,
    queuedAt: entry.queuedAt.toISOString(),
    executedAt: entry.executedAt?.toISOString() ?? null,
    failedAt: entry.failedAt?.toISOString() ?? null,
  }));
  const serializedLedger = ledgerRows.map((entry) => ({
    ...entry,
    kind: entry.kind as LedgerEntryRecord["kind"],
    externalEventId: entry.externalEventId,
    metadata: entry.metadata as Record<string, unknown>,
    createdAt: entry.createdAt.toISOString(),
  }));

  return {
    viewer,
    balance: {
      viewerId: viewer.id,
      currentBalance: balance?.currentBalance ?? 0,
      lifetimeEarned: balance?.lifetimeEarned ?? 0,
      lifetimeSpent: balance?.lifetimeSpent ?? 0,
      lastSyncedAt: balance?.lastSyncedAt.toISOString() ?? new Date().toISOString(),
    },
    redemptions: serializedRedemptions,
    spendingHistory: buildSpendingHistory({
      redemptions: serializedRedemptions,
      ledger: serializedLedger,
    }),
  };
}

export async function getViewerBalanceFromChatCommand(input: {
  viewerExternalId: string;
  youtubeDisplayName?: string | null;
  youtubeHandle?: string | null;
  source: string;
}) {
  const viewerExternalId = input.viewerExternalId.trim();
  if (!viewerExternalId) {
    throw new Error("viewer_external_id_required");
  }

  const viewer = await withViewerByYoutubeChannelId(viewerExternalId);
  if (!viewer) {
    throw new Error("viewer_not_ready");
  }

  const unifiedViewer = await resolveUnifiedViewerForLinkedChannel(viewer);
  const dashboard = await getViewerPoints(unifiedViewer.id);
  if (!dashboard) {
    throw new Error("viewer_not_ready");
  }

  return {
    viewer: dashboard.viewer,
    balance: dashboard.balance,
    source: input.source,
  };
}

export async function adjustViewerBalance({
  viewerId,
  amount,
  reason,
  kind = "manual_adjustment",
  source = "admin",
}: {
  viewerId: string;
  amount: number;
  reason: string;
  kind?: LedgerEntryRecord["kind"];
  source?: string;
}) {
  const db = getDb();

  if (isDemoMode || !db) {
    const store = getDemoStore();
    const viewer = getDemoViewerById(store, viewerId);
    if (!viewer) {
      throw new Error("viewer_not_found");
    }
    const balance = getBalance(store, viewerId);
    balance.currentBalance += amount;
    if (amount > 0) {
      balance.lifetimeEarned += amount;
    } else {
      balance.lifetimeSpent += Math.abs(amount);
    }
    balance.lastSyncedAt = new Date().toISOString();

    return createLedgerEntry(store, {
      viewerId,
      kind,
      amount,
      source,
      externalEventId: null,
      metadata: { reason },
    });
  }

  const viewer = await withViewerById(viewerId);
  if (!viewer) {
    throw new Error("viewer_not_found");
  }

  await db.transaction((tx) => adjustPipetz(tx, {
    viewerId,
    kind,
    amount,
    source,
    metadata: { reason },
  }));
}
