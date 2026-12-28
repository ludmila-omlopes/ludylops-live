import { randomUUID } from "node:crypto";
import { eq, desc } from "drizzle-orm";

import { getDb } from "@/lib/db/client";
import { openPipetzWallet, deletePipetzWallet, movePipetzWallet } from "@/lib/db/pipetz-wallet";
import {
  googleAccounts,
  googleAccountViewers,
  users,
  viewerBalances,
  betEntries,
  creatorBalances,
  creatorLedger,
  economyViewerRedirects,
  pointLedger,
  redemptions,
  viewerLinks,
} from "@/lib/db/schema";
import { isDemoMode } from "@/lib/env";
import { normalizeYoutubeHandle } from "@/lib/youtube/identity";
import type {
  GoogleAccountRecord,
  GoogleAccountViewerRecord,
  ViewerRecord,
  AdminViewerChannelAttachResult,
  AdminViewerDirectoryRecord,
  AdminViewerLinkResult,
  ViewerChannelOptionRecord,
  ViewerBalanceRecord,
  ViewerLinkRecord,
} from "@/lib/types";
import {
  getBalance,
  getDemoStore,
  getDemoViewerById,
  getDemoViewerByYoutubeChannelId,
  getDemoViewerGoogleAccountLink,
  type DemoStore,
} from "@/lib/db/demo-store";
import {
  consolidateAccountEconomies,
  lockEconomyIdentity,
  mergeCreatorEconomies,
} from "@/lib/creators/economy-identity";
import {
  mergeCommunityIdentity,
  mergeDemoCommunityIdentity,
} from "@/lib/creators/community-identity.server";
import {
  consolidateDemoAccountEconomies,
  economyDemoStore,
  mergeDemoEconomies,
} from "@/lib/creators/economy-demo";
import { shortCode } from "@/lib/utils";
import {
  buildViewerRecord,
  ensureViewerFromStreamerbotIdentity,
  getViewerPoints,
  resolveUnifiedViewerForLinkedChannel,
  serializeGoogleAccount,
  serializeViewer,
  serializeViewerBalance,
  shouldExcludeFromRanking,
  withGoogleAccountById,
  withGoogleAccountViewerLinkByViewerId,
  withViewerById,
  withViewerByYoutubeChannelId,
} from "@/lib/db/viewers";

/** Google accounts and their YouTube channels: signing in, linking a channel by chat code and joining the identities of one person. */

function buildSyntheticYoutubeChannelId(input: { googleUserId: string | null; email: string }) {
  const base = input.googleUserId ?? input.email.toLowerCase();
  return `session:${base}`.slice(0, 128);
}

type SessionYoutubeChannel = {
  youtubeChannelId: string;
  youtubeDisplayName: string;
  youtubeHandle?: string | null;
};

type SessionBootstrapInput = {
  googleUserId: string | null;
  email: string | null;
  name: string | null;
  image: string | null;
  youtubeChannels?: SessionYoutubeChannel[] | null;
};

type GoogleAccountSessionState = {
  googleAccount: GoogleAccountRecord;
  activeViewer: ViewerRecord;
};

type ViewerLinkClaimResult = {
  googleAccountId: string;
  viewer: ViewerRecord;
  mergedSyntheticViewer: boolean;
  link: ViewerLinkRecord;
};

function buildViewerChannelOption(viewer: ViewerRecord, balance: ViewerBalanceRecord): ViewerChannelOptionRecord {
  return {
    id: viewer.id,
    youtubeChannelId: viewer.youtubeChannelId,
    youtubeDisplayName: viewer.youtubeDisplayName,
    youtubeHandle: viewer.youtubeHandle ?? null,
    isLinked: viewer.isLinked,
    currentBalance: balance.currentBalance,
    lifetimeEarned: balance.lifetimeEarned,
    lifetimeSpent: balance.lifetimeSpent,
    hasPlatformData:
      balance.currentBalance !== 0 || balance.lifetimeEarned !== 0 || balance.lifetimeSpent !== 0,
  };
}

function buildGoogleAccountRecord(input: {
  googleUserId: string | null;
  email: string;
  name: string | null;
  image: string | null;
}) {
  return {
    id: randomUUID(),
    googleUserId: input.googleUserId,
    email: input.email,
    displayName: input.name,
    avatarUrl: input.image,
    activeViewerId: null,
    crossAccountProtectionState: "ok",
    crossAccountProtectionEvent: null,
    crossAccountProtectionReason: null,
    crossAccountProtectionUpdatedAt: new Date().toISOString(),
    sessionsRevokedAt: null,
    createdAt: new Date().toISOString(),
  } satisfies GoogleAccountRecord;
}

function buildGoogleAccountViewerLink(input: { googleAccountId: string; viewerId: string }) {
  return {
    id: randomUUID(),
    googleAccountId: input.googleAccountId,
    viewerId: input.viewerId,
    createdAt: new Date().toISOString(),
  } satisfies GoogleAccountViewerRecord;
}

function serializeViewerLink(row: typeof viewerLinks.$inferSelect): ViewerLinkRecord {
  return {
    id: row.id,
    googleAccountId: row.googleAccountId,
    linkCode: row.linkCode,
    expiresAt: row.expiresAt.toISOString(),
    claimedAt: row.claimedAt?.toISOString() ?? null,
  };
}

function buildViewerLinkRecord(input: { googleAccountId: string; codeSize?: number; expiresInMinutes?: number }) {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + (input.expiresInMinutes ?? 15) * 60 * 1000);

  return {
    id: randomUUID(),
    googleAccountId: input.googleAccountId,
    linkCode: shortCode(input.codeSize ?? 6),
    expiresAt: expiresAt.toISOString(),
    claimedAt: null,
  } satisfies ViewerLinkRecord;
}

function normalizeSessionYoutubeChannels(channels: SessionBootstrapInput["youtubeChannels"]) {
  const seen = new Set<string>();
  return (channels ?? []).flatMap((channel) => {
    const youtubeChannelId = channel.youtubeChannelId.trim();
    if (!youtubeChannelId || seen.has(youtubeChannelId)) {
      return [];
    }
    seen.add(youtubeChannelId);
    return [
      {
        youtubeChannelId,
        youtubeDisplayName: channel.youtubeDisplayName.trim() || youtubeChannelId,
        youtubeHandle: normalizeYoutubeHandle(channel.youtubeHandle),
      } satisfies SessionYoutubeChannel,
    ];
  });
}

function isSyntheticYoutubeChannelId(youtubeChannelId: string) {
  return youtubeChannelId.startsWith("session:");
}

function isSyntheticViewer(viewer: ViewerRecord | null) {
  return Boolean(viewer && isSyntheticYoutubeChannelId(viewer.youtubeChannelId));
}

function buildAdminViewerDirectoryRecord(input: {
  viewer: ViewerRecord;
  balance?: ViewerBalanceRecord | null;
  googleAccount?: GoogleAccountRecord | null;
}) {
  return {
    id: input.viewer.id,
    email: input.viewer.email,
    googleUserId: input.viewer.googleUserId,
    youtubeChannelId: input.viewer.youtubeChannelId,
    youtubeDisplayName: input.viewer.youtubeDisplayName,
    youtubeHandle: input.viewer.youtubeHandle ?? null,
    avatarUrl: input.viewer.avatarUrl,
    isLinked: input.viewer.isLinked,
    excludeFromRanking: input.viewer.excludeFromRanking,
    createdAt: input.viewer.createdAt,
    currentBalance: input.balance?.currentBalance ?? null,
    lifetimeEarned: input.balance?.lifetimeEarned ?? null,
    lifetimeSpent: input.balance?.lifetimeSpent ?? null,
    lastSyncedAt: input.balance?.lastSyncedAt ?? null,
    googleAccountId: input.googleAccount?.id ?? null,
    googleAccountEmail: input.googleAccount?.email ?? null,
    googleAccountDisplayName: input.googleAccount?.displayName ?? null,
    googleAccountActiveViewerId: input.googleAccount?.activeViewerId ?? null,
    isSyntheticYoutubeChannel: isSyntheticYoutubeChannelId(input.viewer.youtubeChannelId),
  } satisfies AdminViewerDirectoryRecord;
}

function sortAdminViewerDirectory(entries: AdminViewerDirectoryRecord[]) {
  return [...entries].sort((left, right) => {
    const linkedDelta = Number(right.isLinked) - Number(left.isLinked);
    if (linkedDelta !== 0) {
      return linkedDelta;
    }

    const googleDelta = Number(Boolean(right.googleAccountId)) - Number(Boolean(left.googleAccountId));
    if (googleDelta !== 0) {
      return googleDelta;
    }

    const syntheticDelta = Number(left.isSyntheticYoutubeChannel) - Number(right.isSyntheticYoutubeChannel);
    if (syntheticDelta !== 0) {
      return syntheticDelta;
    }

    const nameDelta = left.youtubeDisplayName.localeCompare(right.youtubeDisplayName);
    if (nameDelta !== 0) {
      return nameDelta;
    }

    return left.createdAt.localeCompare(right.createdAt);
  });
}

function filterVisibleViewerChannels(channels: ViewerChannelOptionRecord[]) {
  const hasRealChannels = channels.some((channel) => !isSyntheticYoutubeChannelId(channel.youtubeChannelId));
  if (!hasRealChannels) {
    return channels;
  }
  return channels.filter((channel) => !isSyntheticYoutubeChannelId(channel.youtubeChannelId));
}

function viewerHasStoredActivity(input: {
  currentBalance: number;
  lifetimeEarned: number;
  lifetimeSpent: number;
  hasLedger: boolean;
  hasRedemptions: boolean;
  hasBetEntries: boolean;
}) {
  return (
    input.currentBalance !== 0 ||
    input.lifetimeEarned !== 0 ||
    input.lifetimeSpent !== 0 ||
    input.hasLedger ||
    input.hasRedemptions ||
    input.hasBetEntries
  );
}

function getDemoViewerActivity(store: DemoStore, viewerId: string) {
  const balance = getBalance(store, viewerId);
  return {
    currentBalance: balance.currentBalance,
    lifetimeEarned: balance.lifetimeEarned,
    lifetimeSpent: balance.lifetimeSpent,
    hasLedger: store.ledger.some((entry) => entry.viewerId === viewerId)
      || economyDemoStore().entries.some((entry) => entry.viewerId === viewerId)
      || Object.values(economyDemoStore().redirects).includes(viewerId),
    hasRedemptions: store.redemptions.some((entry) => entry.viewerId === viewerId),
    hasBetEntries: store.betEntries.some((entry) => entry.viewerId === viewerId),
  };
}

type ViewerMergeResult = {
  merged: boolean;
  transferredOwnerLink: boolean;
};

function mergeDemoViewerIntoTarget(input: {
  store: DemoStore;
  googleAccountId: string;
  sourceViewerId: string;
  targetViewerId: string;
}): ViewerMergeResult {
  const { store, googleAccountId, sourceViewerId, targetViewerId } = input;
  if (sourceViewerId === targetViewerId) {
    return { merged: false, transferredOwnerLink: false };
  }

  const sourceViewer = getDemoViewerById(store, sourceViewerId);
  const targetViewer = getDemoViewerById(store, targetViewerId);
  if (!sourceViewer || !targetViewer) {
    return { merged: false, transferredOwnerLink: false };
  }

  const targetBetIds = new Set(
    store.betEntries.filter((entry) => entry.viewerId === targetViewerId).map((entry) => entry.betId),
  );
  const hasConflictingBetEntries = store.betEntries.some(
    (entry) => entry.viewerId === sourceViewerId && targetBetIds.has(entry.betId),
  );
  if (hasConflictingBetEntries) {
    return { merged: false, transferredOwnerLink: false };
  }

  const sourceOwnerLink = getDemoViewerGoogleAccountLink(store, sourceViewerId);
  const targetOwnerLink = getDemoViewerGoogleAccountLink(store, targetViewerId);
  if (sourceOwnerLink && sourceOwnerLink.googleAccountId !== googleAccountId) {
    return { merged: false, transferredOwnerLink: false };
  }
  if (
    targetOwnerLink &&
    sourceOwnerLink &&
    targetOwnerLink.googleAccountId !== sourceOwnerLink.googleAccountId
  ) {
    return { merged: false, transferredOwnerLink: false };
  }

  const sourceBalance = getBalance(store, sourceViewerId);
  const targetBalance = getBalance(store, targetViewerId);
  mergeDemoEconomies(sourceViewerId, targetViewerId);
  mergeDemoCommunityIdentity(sourceViewerId, targetViewerId);
  targetViewer.googleUserId ??= sourceViewer.googleUserId;
  targetViewer.email ??= sourceViewer.email;
  targetViewer.avatarUrl ??= sourceViewer.avatarUrl;
  targetViewer.isLinked = targetViewer.isLinked || sourceViewer.isLinked || Boolean(sourceOwnerLink);
  targetViewer.excludeFromRanking = targetViewer.excludeFromRanking || sourceViewer.excludeFromRanking;
  targetBalance.currentBalance += sourceBalance.currentBalance;
  targetBalance.lifetimeEarned += sourceBalance.lifetimeEarned;
  targetBalance.lifetimeSpent += sourceBalance.lifetimeSpent;
  targetBalance.lastSyncedAt =
    sourceBalance.lastSyncedAt > targetBalance.lastSyncedAt ? sourceBalance.lastSyncedAt : targetBalance.lastSyncedAt;

  for (const entry of store.ledger) {
    if (entry.viewerId === sourceViewerId) {
      entry.viewerId = targetViewerId;
    }
  }
  for (const entry of store.redemptions) {
    if (entry.viewerId === sourceViewerId) {
      entry.viewerId = targetViewerId;
    }
  }
  for (const entry of store.betEntries) {
    if (entry.viewerId === sourceViewerId) {
      entry.viewerId = targetViewerId;
    }
  }
  for (const entry of store.gameSuggestions) {
    if (entry.viewerId === sourceViewerId) {
      entry.viewerId = targetViewerId;
    }
  }
  for (const entry of store.gameSuggestionBoosts) {
    if (entry.viewerId === sourceViewerId) {
      entry.viewerId = targetViewerId;
    }
  }
  for (const entry of store.videoSuggestions) {
    if (entry.viewerId === sourceViewerId) {
      entry.viewerId = targetViewerId;
    }
  }
  for (const entry of store.videoSuggestionBoosts) {
    if (entry.viewerId === sourceViewerId) {
      entry.viewerId = targetViewerId;
    }
  }
  for (const entry of store.creatorSuggestions) {
    if (entry.viewerId === sourceViewerId) {
      entry.viewerId = targetViewerId;
    }
  }
  for (const entry of store.creatorSuggestionBoosts) {
    if (entry.viewerId === sourceViewerId) {
      entry.viewerId = targetViewerId;
    }
  }
  for (const account of store.googleAccounts) {
    if (account.activeViewerId === sourceViewerId) {
      account.activeViewerId = targetViewerId;
    }
  }

  let transferredOwnerLink = false;
  if (sourceOwnerLink && !targetOwnerLink) {
    sourceOwnerLink.viewerId = targetViewerId;
    transferredOwnerLink = true;
  } else if (sourceOwnerLink) {
    store.googleAccountViewers = store.googleAccountViewers.filter((entry) => entry.viewerId !== sourceViewerId);
  }

  store.balances = store.balances.filter((entry) => entry.viewerId !== sourceViewerId);
  store.viewers = store.viewers.filter((entry) => entry.id !== sourceViewerId);

  return { merged: true, transferredOwnerLink };
}

async function mergeViewerIntoTarget(input: {
  googleAccountId: string;
  sourceViewerId: string;
  targetViewerId: string;
}): Promise<ViewerMergeResult> {
  if (input.sourceViewerId === input.targetViewerId) {
    return { merged: false, transferredOwnerLink: false };
  }

  const db = getDb();
  if (isDemoMode || !db) {
    return mergeDemoViewerIntoTarget({
      store: getDemoStore(),
      googleAccountId: input.googleAccountId,
      sourceViewerId: input.sourceViewerId,
      targetViewerId: input.targetViewerId,
    });
  }

  return db.transaction(async (tx) => {
    await lockEconomyIdentity(tx, true);
    const [sourceViewer, targetViewer, sourceOwnerLink, targetOwnerLink] =
      await Promise.all([
        tx.select().from(users).where(eq(users.id, input.sourceViewerId)).limit(1),
        tx.select().from(users).where(eq(users.id, input.targetViewerId)).limit(1),
        tx
          .select()
          .from(googleAccountViewers)
          .where(eq(googleAccountViewers.viewerId, input.sourceViewerId))
          .limit(1),
        tx
          .select()
          .from(googleAccountViewers)
          .where(eq(googleAccountViewers.viewerId, input.targetViewerId))
          .limit(1),
      ]);

    if (!sourceViewer[0] || !targetViewer[0]) {
      return { merged: false, transferredOwnerLink: false };
    }
    if (sourceOwnerLink[0] && sourceOwnerLink[0].googleAccountId !== input.googleAccountId) {
      return { merged: false, transferredOwnerLink: false };
    }
    if (
      sourceOwnerLink[0] &&
      targetOwnerLink[0] &&
      sourceOwnerLink[0].googleAccountId !== targetOwnerLink[0].googleAccountId
    ) {
      return { merged: false, transferredOwnerLink: false };
    }

    const [sourceBetRows, targetBetRows] = await Promise.all([
      tx.select({ betId: betEntries.betId }).from(betEntries).where(eq(betEntries.viewerId, input.sourceViewerId)),
      tx.select({ betId: betEntries.betId }).from(betEntries).where(eq(betEntries.viewerId, input.targetViewerId)),
    ]);
    const targetBetIds = new Set(targetBetRows.map((entry) => entry.betId));
    const hasConflictingBetEntries = sourceBetRows.some((entry) => targetBetIds.has(entry.betId));
    if (hasConflictingBetEntries) {
      return { merged: false, transferredOwnerLink: false };
    }

    await mergeCreatorEconomies(tx, input.sourceViewerId, input.targetViewerId);
    await tx.update(redemptions).set({ viewerId: input.targetViewerId }).where(eq(redemptions.viewerId, input.sourceViewerId));
    await tx.update(betEntries).set({ viewerId: input.targetViewerId }).where(eq(betEntries.viewerId, input.sourceViewerId));
    // Game, video and creator suggestions, free votes and community ownership, for every creator.
    await mergeCommunityIdentity(tx, input.sourceViewerId, input.targetViewerId);
    await tx
      .update(googleAccounts)
      .set({ activeViewerId: input.targetViewerId })
      .where(eq(googleAccounts.activeViewerId, input.sourceViewerId));

    let transferredOwnerLink = false;
    if (sourceOwnerLink[0] && !targetOwnerLink[0]) {
      await tx
        .update(googleAccountViewers)
        .set({ viewerId: input.targetViewerId })
        .where(eq(googleAccountViewers.id, sourceOwnerLink[0].id));
      transferredOwnerLink = true;
    } else if (sourceOwnerLink[0]) {
      await tx.delete(googleAccountViewers).where(eq(googleAccountViewers.viewerId, input.sourceViewerId));
    }

    // After the bets, in the same order a payout takes them, so the two never block each other.
    await movePipetzWallet(tx, input.sourceViewerId, input.targetViewerId);
    await deletePipetzWallet(tx, input.sourceViewerId);
    await tx.delete(users).where(eq(users.id, input.sourceViewerId));

    return { merged: true, transferredOwnerLink };
  });
}

function pruneDemoSyntheticViewersForGoogleAccount(store: DemoStore, googleAccountId: string, preservedViewerIds: string[]) {
  const viewers = listDemoViewersForGoogleAccount(store, googleAccountId);
  const hasRealViewer = viewers.some((viewer) => !isSyntheticYoutubeChannelId(viewer.youtubeChannelId));
  if (!hasRealViewer) {
    return;
  }

  const protectedIds = new Set(preservedViewerIds);
  const removableIds = new Set(
    viewers
      .filter((viewer) => isSyntheticYoutubeChannelId(viewer.youtubeChannelId) && !protectedIds.has(viewer.id))
      .filter((viewer) => !viewerHasStoredActivity(getDemoViewerActivity(store, viewer.id)))
      .map((viewer) => viewer.id),
  );
  if (removableIds.size === 0) {
    return;
  }

  store.googleAccountViewers = store.googleAccountViewers.filter((entry) => !removableIds.has(entry.viewerId));
  store.balances = store.balances.filter((entry) => !removableIds.has(entry.viewerId));
  store.viewers = store.viewers.filter((entry) => !removableIds.has(entry.id));
}

function getDemoGoogleAccountByIdentity(
  store: DemoStore,
  input: Pick<SessionBootstrapInput, "googleUserId" | "email">,
) {
  if (input.googleUserId) {
    const account = store.googleAccounts.find((entry) => entry.googleUserId === input.googleUserId);
    if (account) {
      return account;
    }
  }

  if (!input.email) {
    return null;
  }

  return store.googleAccounts.find((entry) => entry.email === input.email) ?? null;
}

function getDemoGoogleAccountViewerLinks(store: DemoStore, googleAccountId: string) {
  return store.googleAccountViewers.filter((entry) => entry.googleAccountId === googleAccountId);
}

function listDemoViewersForGoogleAccount(store: DemoStore, googleAccountId: string) {
  return getDemoGoogleAccountViewerLinks(store, googleAccountId)
    .map((entry) => getDemoViewerById(store, entry.viewerId))
    .filter((entry): entry is ViewerRecord => Boolean(entry));
}

function listDemoViewerChannels(googleAccountId: string) {
  const store = getDemoStore();
  return listDemoViewersForGoogleAccount(store, googleAccountId).map((viewer) =>
    buildViewerChannelOption(viewer, getBalance(store, viewer.id)),
  );
}

async function withGoogleAccountByIdentity(input: Pick<SessionBootstrapInput, "googleUserId" | "email">) {
  const db = getDb();

  if (isDemoMode || !db) {
    return getDemoGoogleAccountByIdentity(getDemoStore(), input);
  }

  if (input.googleUserId) {
    const [byGoogleId] = await db
      .select()
      .from(googleAccounts)
      .where(eq(googleAccounts.googleUserId, input.googleUserId))
      .limit(1);
    if (byGoogleId) {
      return serializeGoogleAccount(byGoogleId);
    }
  }

  if (!input.email) {
    return null;
  }

  const [byEmail] = await db.select().from(googleAccounts).where(eq(googleAccounts.email, input.email)).limit(1);
  return byEmail ? serializeGoogleAccount(byEmail) : null;
}

export async function getGoogleAccountByIdentity(input: Pick<SessionBootstrapInput, "googleUserId" | "email">) {
  return withGoogleAccountByIdentity(input);
}

async function withViewerLinkByGoogleAccountId(googleAccountId: string) {
  const db = getDb();

  if (isDemoMode || !db) {
    const store = getDemoStore() as DemoStore & { viewerLinks?: ViewerLinkRecord[] };
    return store.viewerLinks?.find((entry) => entry.googleAccountId === googleAccountId) ?? null;
  }

  const [link] = await db
    .select()
    .from(viewerLinks)
    .where(eq(viewerLinks.googleAccountId, googleAccountId))
    .limit(1);

  return link ? serializeViewerLink(link) : null;
}

async function withViewerLinkByCode(linkCode: string) {
  const db = getDb();
  const normalizedCode = linkCode.trim().toUpperCase();

  if (isDemoMode || !db) {
    const store = getDemoStore() as DemoStore & { viewerLinks?: ViewerLinkRecord[] };
    return store.viewerLinks?.find((entry) => entry.linkCode === normalizedCode) ?? null;
  }

  const [link] = await db
    .select()
    .from(viewerLinks)
    .where(eq(viewerLinks.linkCode, normalizedCode))
    .limit(1);

  return link ? serializeViewerLink(link) : null;
}

async function transferViewerBalanceToUnifiedViewer(input: {
  sourceViewerId: string;
  targetViewerId: string;
}) {
  if (input.sourceViewerId === input.targetViewerId) {
    return;
  }

  const db = getDb();
  if (isDemoMode || !db) {
    const store = getDemoStore();
    const sourceBalance = getBalance(store, input.sourceViewerId);
    const targetBalance = getBalance(store, input.targetViewerId);
    mergeDemoEconomies(input.sourceViewerId, input.targetViewerId, true);

    targetBalance.currentBalance += sourceBalance.currentBalance;
    targetBalance.lifetimeEarned += sourceBalance.lifetimeEarned;
    targetBalance.lifetimeSpent += sourceBalance.lifetimeSpent;
    targetBalance.lastSyncedAt =
      new Date(sourceBalance.lastSyncedAt).getTime() > new Date(targetBalance.lastSyncedAt).getTime()
        ? sourceBalance.lastSyncedAt
        : targetBalance.lastSyncedAt;

    sourceBalance.currentBalance = 0;
    sourceBalance.lifetimeEarned = 0;
    sourceBalance.lifetimeSpent = 0;
    sourceBalance.lastSyncedAt = new Date().toISOString();

    for (const entry of store.ledger) {
      if (entry.viewerId === input.sourceViewerId) {
        entry.viewerId = input.targetViewerId;
      }
    }
    return;
  }

  await db.transaction(async (tx) => {
    await mergeCreatorEconomies(tx, input.sourceViewerId, input.targetViewerId, true);
    await movePipetzWallet(tx, input.sourceViewerId, input.targetViewerId);
  });
}

async function listViewersForGoogleAccount(googleAccountId: string) {
  const db = getDb();

  if (isDemoMode || !db) {
    return listDemoViewersForGoogleAccount(getDemoStore(), googleAccountId);
  }

  const rows = await db
    .select({
      viewer: users,
    })
    .from(googleAccountViewers)
    .innerJoin(users, eq(googleAccountViewers.viewerId, users.id))
    .where(eq(googleAccountViewers.googleAccountId, googleAccountId))
    .orderBy(desc(googleAccountViewers.createdAt));

  return rows.map(({ viewer }) => serializeViewer(viewer));
}

async function pruneSyntheticViewersForGoogleAccount(googleAccountId: string, preservedViewerIds: string[]) {
  const db = getDb();

  if (isDemoMode || !db) {
    pruneDemoSyntheticViewersForGoogleAccount(getDemoStore(), googleAccountId, preservedViewerIds);
    return;
  }

  const viewers = await listViewersForGoogleAccount(googleAccountId);
  const hasRealViewer = viewers.some((viewer) => !isSyntheticYoutubeChannelId(viewer.youtubeChannelId));
  if (!hasRealViewer) {
    return;
  }

  const protectedIds = new Set(preservedViewerIds);
  const removableViewerIds: string[] = [];

  for (const viewer of viewers) {
    if (!isSyntheticYoutubeChannelId(viewer.youtubeChannelId) || protectedIds.has(viewer.id)) {
      continue;
    }

    // New currency activity and redirect targets keep a global identity alive.
    const [communityBalance, communityEntry, redirect] = await Promise.all([
      db.select({ id: creatorBalances.viewerId }).from(creatorBalances).where(eq(creatorBalances.viewerId, viewer.id)).limit(1),
      db.select({ id: creatorLedger.id }).from(creatorLedger).where(eq(creatorLedger.viewerId, viewer.id)).limit(1),
      db.select({ id: economyViewerRedirects.sourceViewerId }).from(economyViewerRedirects).where(eq(economyViewerRedirects.targetViewerId, viewer.id)).limit(1),
    ]);
    if (communityBalance.length || communityEntry.length || redirect.length) continue;

    const [balance, ledger, redemption, betEntry] = await Promise.all([
      db.select().from(viewerBalances).where(eq(viewerBalances.viewerId, viewer.id)).limit(1),
      db.select({ id: pointLedger.id }).from(pointLedger).where(eq(pointLedger.viewerId, viewer.id)).limit(1),
      db.select({ id: redemptions.id }).from(redemptions).where(eq(redemptions.viewerId, viewer.id)).limit(1),
      db.select({ id: betEntries.id }).from(betEntries).where(eq(betEntries.viewerId, viewer.id)).limit(1),
    ]);

    const storedActivity = viewerHasStoredActivity({
      currentBalance: balance[0]?.currentBalance ?? 0,
      lifetimeEarned: balance[0]?.lifetimeEarned ?? 0,
      lifetimeSpent: balance[0]?.lifetimeSpent ?? 0,
      hasLedger: Boolean(ledger[0]),
      hasRedemptions: Boolean(redemption[0]),
      hasBetEntries: Boolean(betEntry[0]),
    });
    if (!storedActivity) {
      removableViewerIds.push(viewer.id);
    }
  }

  if (removableViewerIds.length === 0) {
    return;
  }

  for (const viewerId of removableViewerIds) {
    await db.transaction(async (tx) => {
      await lockEconomyIdentity(tx, true);
      const [balance, entry, redirect] = await Promise.all([
        tx.select({ id: creatorBalances.viewerId }).from(creatorBalances).where(eq(creatorBalances.viewerId, viewerId)).limit(1),
        tx.select({ id: creatorLedger.id }).from(creatorLedger).where(eq(creatorLedger.viewerId, viewerId)).limit(1),
        tx.select({ id: economyViewerRedirects.sourceViewerId }).from(economyViewerRedirects).where(eq(economyViewerRedirects.targetViewerId, viewerId)).limit(1),
      ]);
      if (balance.length || entry.length || redirect.length) return;
      await tx.delete(googleAccountViewers).where(eq(googleAccountViewers.viewerId, viewerId));
      await deletePipetzWallet(tx, viewerId);
      await tx.delete(users).where(eq(users.id, viewerId));
    });
  }
}

export async function listViewerChannelsForGoogleAccount(googleAccountId: string) {
  const googleAccount = await withGoogleAccountById(googleAccountId);
  if (!googleAccount) {
    return [];
  }

  const sortChannels = (channels: ViewerChannelOptionRecord[]) =>
    [...channels].sort((a, b) => a.youtubeDisplayName.localeCompare(b.youtubeDisplayName));
  const withUnifiedBalances = async (channels: ViewerChannelOptionRecord[]) =>
    Promise.all(
      channels.map(async (channel) => {
        const viewer = await withViewerById(channel.id);
        const unifiedViewer = viewer ? await resolveUnifiedViewerForLinkedChannel(viewer) : null;
        if (!unifiedViewer || unifiedViewer.id === channel.id) {
          return channel;
        }

        const dashboard = await getViewerPoints(unifiedViewer.id);
        return dashboard
          ? {
              ...channel,
              currentBalance: dashboard.balance.currentBalance,
              lifetimeEarned: dashboard.balance.lifetimeEarned,
              lifetimeSpent: dashboard.balance.lifetimeSpent,
            }
          : channel;
      }),
    );

  const db = getDb();
  if (isDemoMode || !db) {
    return sortChannels(await withUnifiedBalances(filterVisibleViewerChannels(listDemoViewerChannels(googleAccountId))));
  }

  const rows = await db
    .select({
      viewer: users,
      balance: viewerBalances,
    })
    .from(googleAccountViewers)
    .innerJoin(users, eq(googleAccountViewers.viewerId, users.id))
    .leftJoin(viewerBalances, eq(users.id, viewerBalances.viewerId))
    .where(eq(googleAccountViewers.googleAccountId, googleAccountId))
    .orderBy(desc(googleAccountViewers.createdAt));

  return sortChannels(
    await withUnifiedBalances(
      filterVisibleViewerChannels(
        rows.map(({ viewer, balance }) => buildViewerChannelOption(serializeViewer(viewer), balance ? serializeViewerBalance(balance) : {
          viewerId: viewer.id, currentBalance: 0, lifetimeEarned: 0, lifetimeSpent: 0, lastSyncedAt: viewer.createdAt.toISOString(),
        })),
      ),
    ),
  );
}

export async function setActiveViewerForGoogleAccount(googleAccountId: string, viewerId: string) {
  const channels = await listViewerChannelsForGoogleAccount(googleAccountId);
  if (!channels.some((entry) => entry.id === viewerId)) {
    return null;
  }

  const db = getDb();
  if (isDemoMode || !db) {
    const store = getDemoStore();
    const account = store.googleAccounts.find((entry) => entry.id === googleAccountId);
    if (!account) {
      return null;
    }
    consolidateDemoAccountEconomies(googleAccountId, viewerId);
    account.activeViewerId = viewerId;
    return getDemoViewerById(store, viewerId);
  }

  await db.transaction(async (tx) => {
    await consolidateAccountEconomies(tx, googleAccountId, viewerId);
    await tx.update(googleAccounts).set({ activeViewerId: viewerId }).where(eq(googleAccounts.id, googleAccountId));
  });

  return withViewerById(viewerId);
}

export async function getSessionViewerState(
  input: Pick<SessionBootstrapInput, "googleUserId" | "email">,
): Promise<GoogleAccountSessionState | null> {
  if (!input.email) {
    return null;
  }

  const googleAccount = await withGoogleAccountByIdentity(input);
  if (!googleAccount) {
    return null;
  }

  const visibleChannels = await listViewerChannelsForGoogleAccount(googleAccount.id);
  const activeViewerId = visibleChannels.some((channel) => channel.id === googleAccount.activeViewerId)
    ? googleAccount.activeViewerId
    : visibleChannels[0]?.id;
  if (!activeViewerId) {
    return null;
  }

  const activeViewer = await withViewerById(activeViewerId);
  if (!activeViewer) {
    return null;
  }

  return {
    googleAccount,
    activeViewer,
  };
}

function isViewerLinkUsable(link: ViewerLinkRecord | null, now = Date.now()) {
  return Boolean(
    link &&
      !link.claimedAt &&
      new Date(link.expiresAt).getTime() > now,
  );
}

async function generateUniqueViewerLinkRecord(googleAccountId: string) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const candidate = buildViewerLinkRecord({ googleAccountId });
    const existing = await withViewerLinkByCode(candidate.linkCode);
    if (!existing) {
      return candidate;
    }
  }

  throw new Error("viewer_link_code_generation_failed");
}

export async function issueViewerLinkCode(googleAccountId: string) {
  const googleAccount = await withGoogleAccountById(googleAccountId);
  if (!googleAccount) {
    throw new Error("google_account_not_found");
  }

  const existing = await withViewerLinkByGoogleAccountId(googleAccountId);
  const nextLink = await generateUniqueViewerLinkRecord(googleAccountId);
  const db = getDb();

  if (isDemoMode || !db) {
    const store = getDemoStore();
    const existingIndex = store.viewerLinks.findIndex((entry) => entry.googleAccountId === googleAccountId);
    if (existingIndex >= 0) {
      store.viewerLinks[existingIndex] = nextLink;
    } else {
      store.viewerLinks.push(nextLink);
    }

    return nextLink;
  }

  if (existing) {
    await db
      .update(viewerLinks)
      .set({
        linkCode: nextLink.linkCode,
        expiresAt: new Date(nextLink.expiresAt),
        claimedAt: null,
      })
      .where(eq(viewerLinks.googleAccountId, googleAccountId));
  } else {
    await db.insert(viewerLinks).values({
      id: nextLink.id,
      googleAccountId: nextLink.googleAccountId,
      linkCode: nextLink.linkCode,
      expiresAt: new Date(nextLink.expiresAt),
      claimedAt: null,
    });
  }

  return (await withViewerLinkByGoogleAccountId(googleAccountId)) ?? nextLink;
}

export async function getViewerLinkCodeState(googleAccountId: string) {
  const link = await withViewerLinkByGoogleAccountId(googleAccountId);
  if (!link) {
    return null;
  }

  if (isViewerLinkUsable(link)) {
    return link;
  }

  return null;
}

export async function claimViewerLinkCodeFromStreamerbot(input: {
  linkCode: string;
  viewerExternalId: string;
  youtubeDisplayName?: string | null;
  youtubeHandle?: string | null;
}): Promise<ViewerLinkClaimResult> {
  const link = await withViewerLinkByCode(input.linkCode);
  if (!link || !isViewerLinkUsable(link)) {
    throw new Error("viewer_link_code_invalid");
  }

  const googleAccount = await withGoogleAccountById(link.googleAccountId);
  if (!googleAccount) {
    throw new Error("google_account_not_found");
  }

  const viewer = await ensureViewerFromStreamerbotIdentity({
    viewerExternalId: input.viewerExternalId,
    youtubeDisplayName: input.youtubeDisplayName,
    youtubeHandle: input.youtubeHandle,
  });
  const ownerLink = await withGoogleAccountViewerLinkByViewerId(viewer.id);

  if (ownerLink && ownerLink.googleAccountId !== googleAccount.id) {
    throw new Error("viewer_owned_by_other_account");
  }

  const currentState = await getSessionViewerState({
    googleUserId: googleAccount.googleUserId,
    email: googleAccount.email,
  });
  const activeViewer = currentState?.activeViewer ?? null;
  const shouldMergeSyntheticViewer = Boolean(
    activeViewer &&
      activeViewer.id !== viewer.id &&
      isSyntheticViewer(activeViewer),
  );

  if (shouldMergeSyntheticViewer) {
    const mergeResult = await mergeViewerIntoTarget({
      googleAccountId: googleAccount.id,
      sourceViewerId: activeViewer!.id,
      targetViewerId: viewer.id,
    });

    if (!mergeResult.merged) {
      throw new Error("viewer_link_merge_failed");
    }
  }

  const db = getDb();
  const refreshedOwnerLink = await withGoogleAccountViewerLinkByViewerId(viewer.id);

  if (isDemoMode || !db) {
    const store = getDemoStore();
    const demoViewer = getDemoViewerById(store, viewer.id);
    const demoAccount = store.googleAccounts.find((entry) => entry.id === googleAccount.id);
    const demoLink = store.viewerLinks.find((entry) => entry.googleAccountId === googleAccount.id);

    if (!demoViewer || !demoAccount || !demoLink) {
      throw new Error("viewer_link_claim_failed");
    }

    demoViewer.googleUserId = demoAccount.googleUserId;
    demoViewer.email = demoAccount.email;
    demoViewer.avatarUrl = demoAccount.avatarUrl ?? demoViewer.avatarUrl;
    demoViewer.isLinked = true;
    demoViewer.excludeFromRanking = shouldExcludeFromRanking(demoAccount.email);

    if (!refreshedOwnerLink) {
      store.googleAccountViewers.push(
        buildGoogleAccountViewerLink({
          googleAccountId: googleAccount.id,
          viewerId: demoViewer.id,
        }),
      );
    }

    const unifiedViewerId = demoAccount.activeViewerId ?? demoViewer.id;
    demoAccount.activeViewerId = unifiedViewerId;
    await transferViewerBalanceToUnifiedViewer({
      sourceViewerId: demoViewer.id,
      targetViewerId: unifiedViewerId,
    });
    demoLink.claimedAt = new Date().toISOString();

    return {
      googleAccountId: googleAccount.id,
      viewer: demoViewer,
      mergedSyntheticViewer: shouldMergeSyntheticViewer,
      link: demoLink,
    };
  }

  await db
    .update(users)
    .set({
      googleUserId: googleAccount.googleUserId,
      email: googleAccount.email,
      avatarUrl: googleAccount.avatarUrl ?? viewer.avatarUrl,
      isLinked: true,
      excludeFromRanking: shouldExcludeFromRanking(googleAccount.email),
    })
    .where(eq(users.id, viewer.id));

  if (!refreshedOwnerLink) {
    const owner = buildGoogleAccountViewerLink({
      googleAccountId: googleAccount.id,
      viewerId: viewer.id,
    });

    await db.insert(googleAccountViewers).values({
      id: owner.id,
      googleAccountId: owner.googleAccountId,
      viewerId: owner.viewerId,
      createdAt: new Date(owner.createdAt),
    });
  }

  const unifiedViewerId = shouldMergeSyntheticViewer ? viewer.id : googleAccount.activeViewerId ?? viewer.id;
  await transferViewerBalanceToUnifiedViewer({
    sourceViewerId: viewer.id,
    targetViewerId: unifiedViewerId,
  });

  if (!googleAccount.activeViewerId) {
    await db
      .update(googleAccounts)
      .set({
        activeViewerId: unifiedViewerId,
      })
      .where(eq(googleAccounts.id, googleAccount.id));
  }

  await db
    .update(viewerLinks)
    .set({
      claimedAt: new Date(),
    })
    .where(eq(viewerLinks.id, link.id));

  return {
    googleAccountId: googleAccount.id,
    viewer: (await withViewerById(viewer.id)) ?? viewer,
    mergedSyntheticViewer: shouldMergeSyntheticViewer,
    link: (await withViewerLinkByGoogleAccountId(googleAccount.id)) ?? link,
  };
}

export async function ensureViewerFromSession(input: SessionBootstrapInput) {
  if (!input.email) {
    return null;
  }

  const youtubeChannels = normalizeSessionYoutubeChannels(input.youtubeChannels);
  const syntheticYoutubeChannelId = buildSyntheticYoutubeChannelId({
    googleUserId: input.googleUserId,
    email: input.email,
  });
  const db = getDb();
  if (isDemoMode || !db) {
    const store = getDemoStore();
    let googleAccount = getDemoGoogleAccountByIdentity(store, input);

    if (!googleAccount) {
      googleAccount = buildGoogleAccountRecord({
        googleUserId: input.googleUserId,
        email: input.email,
        name: input.name,
        image: input.image,
      });
      store.googleAccounts.push(googleAccount);
    }

    const activeViewer = googleAccount.activeViewerId ? getDemoViewerById(store, googleAccount.activeViewerId) : null;
    let reusableSyntheticViewer = isSyntheticViewer(activeViewer) ? activeViewer : null;
    const syncedViewerIds: string[] = [];

    for (const channel of youtubeChannels) {
      let viewer = getDemoViewerByYoutubeChannelId(store, channel.youtubeChannelId);
      let existingOwner = viewer ? getDemoViewerGoogleAccountLink(store, viewer.id) : null;
      if (existingOwner && existingOwner.googleAccountId !== googleAccount.id) {
        continue;
      }

      if (viewer && reusableSyntheticViewer && viewer.id !== reusableSyntheticViewer.id) {
        const mergeResult = await mergeViewerIntoTarget({
          googleAccountId: googleAccount.id,
          sourceViewerId: reusableSyntheticViewer.id,
          targetViewerId: viewer.id,
        });
        if (mergeResult.merged) {
          reusableSyntheticViewer = null;
          existingOwner = mergeResult.transferredOwnerLink
            ? getDemoViewerGoogleAccountLink(store, viewer.id)
            : existingOwner;
        }
      }

      if (!viewer && reusableSyntheticViewer) {
        viewer = reusableSyntheticViewer;
        reusableSyntheticViewer = null;
        existingOwner = getDemoViewerGoogleAccountLink(store, viewer.id);
      }

      if (!viewer) {
        viewer = buildViewerRecord({
          googleUserId: input.googleUserId,
          email: input.email,
          name: input.name,
          image: input.image,
          youtubeChannelId: channel.youtubeChannelId,
          youtubeDisplayName: channel.youtubeDisplayName,
          youtubeHandle: channel.youtubeHandle,
          isLinked: true,
        });
        store.viewers.push(viewer);
        getBalance(store, viewer.id);
      }

      viewer.googleUserId = input.googleUserId;
      viewer.email = input.email;
      viewer.avatarUrl = input.image ?? viewer.avatarUrl;
      viewer.youtubeChannelId = channel.youtubeChannelId;
      viewer.youtubeDisplayName = channel.youtubeDisplayName;
      viewer.youtubeHandle = channel.youtubeHandle ?? viewer.youtubeHandle ?? null;
      viewer.isLinked = true;
      viewer.excludeFromRanking = shouldExcludeFromRanking(input.email);

      if (!existingOwner) {
        store.googleAccountViewers.push(
          buildGoogleAccountViewerLink({
            googleAccountId: googleAccount.id,
            viewerId: viewer.id,
          }),
        );
      }

      syncedViewerIds.push(viewer.id);
    }

    if (youtubeChannels.length > 0) {
      pruneDemoSyntheticViewersForGoogleAccount(store, googleAccount.id, syncedViewerIds);
    }

    let preferredViewer =
      activeViewer && syncedViewerIds.includes(activeViewer.id)
        ? activeViewer
        : syncedViewerIds[0]
          ? getDemoViewerById(store, syncedViewerIds[0])
          : activeViewer ?? listDemoViewersForGoogleAccount(store, googleAccount.id)[0] ?? null;

    if (!preferredViewer) {
      preferredViewer = getDemoViewerByYoutubeChannelId(store, syntheticYoutubeChannelId);
      if (!preferredViewer) {
        preferredViewer = buildViewerRecord({
          googleUserId: input.googleUserId,
          email: input.email,
          name: input.name,
          image: input.image,
          youtubeChannelId: syntheticYoutubeChannelId,
          youtubeDisplayName: input.name ?? input.email.split("@")[0],
          isLinked: false,
        });
        store.viewers.push(preferredViewer);
        getBalance(store, preferredViewer.id);
      }
    }

    preferredViewer.googleUserId = input.googleUserId;
    preferredViewer.email = input.email;
    preferredViewer.avatarUrl = input.image ?? preferredViewer.avatarUrl;
    preferredViewer.excludeFromRanking = shouldExcludeFromRanking(input.email);

    const ownerLink = getDemoViewerGoogleAccountLink(store, preferredViewer.id);
    if (!ownerLink) {
      store.googleAccountViewers.push(
        buildGoogleAccountViewerLink({
          googleAccountId: googleAccount.id,
          viewerId: preferredViewer.id,
        }),
      );
    }

    googleAccount.googleUserId = input.googleUserId;
    googleAccount.email = input.email;
    googleAccount.displayName = input.name;
    googleAccount.avatarUrl = input.image;
    consolidateDemoAccountEconomies(googleAccount.id, preferredViewer.id);
    googleAccount.activeViewerId = preferredViewer.id;

    return preferredViewer;
  }

  let googleAccount = await withGoogleAccountByIdentity(input);
  if (!googleAccount) {
    googleAccount = buildGoogleAccountRecord({
      googleUserId: input.googleUserId,
      email: input.email,
      name: input.name,
      image: input.image,
    });

      await db.insert(googleAccounts).values({
        id: googleAccount.id,
        googleUserId: googleAccount.googleUserId,
        email: googleAccount.email,
        displayName: googleAccount.displayName,
        avatarUrl: googleAccount.avatarUrl,
        activeViewerId: null,
        crossAccountProtectionState: googleAccount.crossAccountProtectionState,
        crossAccountProtectionEvent: googleAccount.crossAccountProtectionEvent,
        crossAccountProtectionReason: googleAccount.crossAccountProtectionReason,
        crossAccountProtectionUpdatedAt: new Date(googleAccount.crossAccountProtectionUpdatedAt),
        sessionsRevokedAt: null,
        createdAt: new Date(googleAccount.createdAt),
      });
  }

  const activeViewer = googleAccount.activeViewerId ? await withViewerById(googleAccount.activeViewerId) : null;
  let reusableSyntheticViewer = isSyntheticViewer(activeViewer) ? activeViewer : null;
  const syncedViewerIds: string[] = [];

  for (const channel of youtubeChannels) {
    let viewer = await withViewerByYoutubeChannelId(channel.youtubeChannelId);
    let existingOwner = viewer ? await withGoogleAccountViewerLinkByViewerId(viewer.id) : null;
    if (existingOwner && existingOwner.googleAccountId !== googleAccount.id) {
      continue;
    }

    if (viewer && reusableSyntheticViewer && viewer.id !== reusableSyntheticViewer.id) {
      const mergeResult = await mergeViewerIntoTarget({
        googleAccountId: googleAccount.id,
        sourceViewerId: reusableSyntheticViewer.id,
        targetViewerId: viewer.id,
      });
      if (mergeResult.merged) {
        reusableSyntheticViewer = null;
        existingOwner = mergeResult.transferredOwnerLink
          ? await withGoogleAccountViewerLinkByViewerId(viewer.id)
          : existingOwner;
      }
    }

    if (!viewer && reusableSyntheticViewer) {
      viewer = reusableSyntheticViewer;
      reusableSyntheticViewer = null;
      existingOwner = await withGoogleAccountViewerLinkByViewerId(viewer.id);
    }

    if (!viewer) {
      viewer = buildViewerRecord({
        googleUserId: input.googleUserId,
        email: input.email,
        name: input.name,
        image: input.image,
        youtubeChannelId: channel.youtubeChannelId,
        youtubeDisplayName: channel.youtubeDisplayName,
        youtubeHandle: channel.youtubeHandle,
        isLinked: true,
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

      await openPipetzWallet(db, viewer.id);
    }

    await db
      .update(users)
      .set({
        googleUserId: input.googleUserId,
        email: input.email,
        youtubeChannelId: channel.youtubeChannelId,
        youtubeDisplayName: channel.youtubeDisplayName,
        youtubeHandle: channel.youtubeHandle ?? viewer.youtubeHandle ?? null,
        avatarUrl: input.image ?? viewer.avatarUrl,
        isLinked: true,
        excludeFromRanking: shouldExcludeFromRanking(input.email),
      })
      .where(eq(users.id, viewer.id));

    if (!existingOwner) {
      const link = buildGoogleAccountViewerLink({
        googleAccountId: googleAccount.id,
        viewerId: viewer.id,
      });
      await db.insert(googleAccountViewers).values({
        id: link.id,
        googleAccountId: link.googleAccountId,
        viewerId: link.viewerId,
        createdAt: new Date(link.createdAt),
      });
    }

    syncedViewerIds.push(viewer.id);
  }

  if (youtubeChannels.length > 0) {
    await pruneSyntheticViewersForGoogleAccount(googleAccount.id, syncedViewerIds);
  }

  let preferredViewer =
    activeViewer && syncedViewerIds.includes(activeViewer.id)
      ? activeViewer
      : syncedViewerIds[0]
        ? await withViewerById(syncedViewerIds[0])
        : activeViewer;

  if (!preferredViewer) {
    const firstLinkedViewer = (await listViewerChannelsForGoogleAccount(googleAccount.id))[0];
    preferredViewer = firstLinkedViewer ? await withViewerById(firstLinkedViewer.id) : null;
  }

  if (!preferredViewer) {
    preferredViewer = await withViewerByYoutubeChannelId(syntheticYoutubeChannelId);
  }

  if (!preferredViewer) {
    preferredViewer = buildViewerRecord({
      googleUserId: input.googleUserId,
      email: input.email,
      name: input.name,
      image: input.image,
      youtubeChannelId: syntheticYoutubeChannelId,
      youtubeDisplayName: input.name ?? input.email.split("@")[0],
      isLinked: false,
    });

    await db.insert(users).values({
      id: preferredViewer.id,
      googleUserId: preferredViewer.googleUserId,
      email: preferredViewer.email,
      youtubeChannelId: preferredViewer.youtubeChannelId,
      youtubeDisplayName: preferredViewer.youtubeDisplayName,
      youtubeHandle: preferredViewer.youtubeHandle,
      avatarUrl: preferredViewer.avatarUrl,
      isLinked: preferredViewer.isLinked,
      excludeFromRanking: preferredViewer.excludeFromRanking,
      createdAt: new Date(preferredViewer.createdAt),
    });

    await openPipetzWallet(db, preferredViewer.id);
  }

  await db
    .update(users)
    .set({
      googleUserId: input.googleUserId,
      email: input.email,
      avatarUrl: input.image ?? preferredViewer.avatarUrl,
      isLinked: preferredViewer.isLinked,
      excludeFromRanking: shouldExcludeFromRanking(input.email),
    })
    .where(eq(users.id, preferredViewer.id));

  const ownerLink = await withGoogleAccountViewerLinkByViewerId(preferredViewer.id);
  if (!ownerLink) {
    const link = buildGoogleAccountViewerLink({
      googleAccountId: googleAccount.id,
      viewerId: preferredViewer.id,
    });
    await db.insert(googleAccountViewers).values({
      id: link.id,
      googleAccountId: link.googleAccountId,
      viewerId: link.viewerId,
      createdAt: new Date(link.createdAt),
    });
  }

  await db.transaction(async (tx) => {
    await consolidateAccountEconomies(tx, googleAccount.id, preferredViewer.id);
    await tx.update(googleAccounts).set({
      googleUserId: input.googleUserId, email: input.email!, displayName: input.name,
      avatarUrl: input.image, activeViewerId: preferredViewer.id,
    }).where(eq(googleAccounts.id, googleAccount.id));
  });

  return withViewerById(preferredViewer.id);
}

export async function listAdminViewerDirectory() {
  const db = getDb();

  if (isDemoMode || !db) {
    const store = getDemoStore();
    const balanceByViewerId = new Map(store.balances.map((entry) => [entry.viewerId, entry]));
    const googleAccountById = new Map(store.googleAccounts.map((entry) => [entry.id, entry]));
    const googleAccountLinkByViewerId = new Map(store.googleAccountViewers.map((entry) => [entry.viewerId, entry]));

    return sortAdminViewerDirectory(
      store.viewers.map((viewer) =>
        buildAdminViewerDirectoryRecord({
          viewer,
          balance: balanceByViewerId.get(viewer.id),
          googleAccount: googleAccountById.get(googleAccountLinkByViewerId.get(viewer.id)?.googleAccountId ?? ""),
        }),
      ),
    );
  }

  const rows = await db
    .select({
      viewer: users,
      balance: viewerBalances,
      googleAccount: googleAccounts,
    })
    .from(users)
    .leftJoin(viewerBalances, eq(users.id, viewerBalances.viewerId))
    .leftJoin(googleAccountViewers, eq(users.id, googleAccountViewers.viewerId))
    .leftJoin(googleAccounts, eq(googleAccountViewers.googleAccountId, googleAccounts.id))
    .orderBy(desc(users.isLinked), users.youtubeDisplayName, users.createdAt);

  return sortAdminViewerDirectory(
    rows.map(({ viewer, balance, googleAccount }) =>
      buildAdminViewerDirectoryRecord({
        viewer: serializeViewer(viewer),
        balance: balance ? serializeViewerBalance(balance) : null,
        googleAccount: googleAccount ? serializeGoogleAccount(googleAccount) : null,
      }),
    ),
  );
}

export async function adminLinkGoogleViewerToYoutubeViewer(input: {
  sourceViewerId: string;
  targetViewerId: string;
}): Promise<AdminViewerLinkResult> {
  if (input.sourceViewerId === input.targetViewerId) {
    throw new Error("Escolha usuarios diferentes para fazer a vinculacao.");
  }

  const [sourceViewer, targetViewer, sourceOwnerLink, targetOwnerLink] = await Promise.all([
    withViewerById(input.sourceViewerId),
    withViewerById(input.targetViewerId),
    withGoogleAccountViewerLinkByViewerId(input.sourceViewerId),
    withGoogleAccountViewerLinkByViewerId(input.targetViewerId),
  ]);

  if (!sourceViewer) {
    throw new Error("Usuario Google nao encontrado.");
  }
  if (!targetViewer) {
    throw new Error("Usuario do YouTube nao encontrado.");
  }
  if (!sourceOwnerLink) {
    throw new Error("O usuario Google selecionado ainda nao esta ligado a uma conta Google.");
  }
  if (!isSyntheticYoutubeChannelId(sourceViewer.youtubeChannelId)) {
    throw new Error("Escolha no campo Google um usuario de sessao Google ainda nao vinculado ao canal final.");
  }
  if (isSyntheticYoutubeChannelId(targetViewer.youtubeChannelId)) {
    throw new Error("Escolha no campo YouTube um canal real do YouTube.");
  }
  if (targetOwnerLink && targetOwnerLink.googleAccountId !== sourceOwnerLink.googleAccountId) {
    throw new Error("Esse usuario do YouTube ja esta vinculado a outra conta Google.");
  }

  const mergeResult = await mergeViewerIntoTarget({
    googleAccountId: sourceOwnerLink.googleAccountId,
    sourceViewerId: input.sourceViewerId,
    targetViewerId: input.targetViewerId,
  });
  if (!mergeResult.merged) {
    throw new Error(
      "Nao foi possivel vincular com seguranca. Verifique se existem conflitos de apostas ou outro vinculo ativo.",
    );
  }

  const updatedDirectory = await listAdminViewerDirectory();
  const updatedViewer = updatedDirectory.find((entry) => entry.id === input.targetViewerId);
  if (!updatedViewer) {
    throw new Error("O vinculo foi aplicado, mas nao consegui recarregar o usuario final.");
  }

  return {
    googleAccountId: sourceOwnerLink.googleAccountId,
    sourceViewerId: input.sourceViewerId,
    targetViewerId: input.targetViewerId,
    transferredOwnerLink: mergeResult.transferredOwnerLink,
    viewer: updatedViewer,
  };
}

export async function adminAttachYoutubeChannelToGoogleAccount(input: {
  googleAccountId: string;
  viewerId: string;
}): Promise<AdminViewerChannelAttachResult> {
  const db = getDb();

  if (isDemoMode || !db) {
    const store = getDemoStore();
    const googleAccount = store.googleAccounts.find((entry) => entry.id === input.googleAccountId);
    if (!googleAccount) {
      throw new Error("Conta Google nao encontrada.");
    }

    const viewer = store.viewers.find((entry) => entry.id === input.viewerId);
    if (!viewer) {
      throw new Error("Canal do YouTube nao encontrado.");
    }
    if (isSyntheticYoutubeChannelId(viewer.youtubeChannelId)) {
      throw new Error("Escolha um canal real do YouTube para adicionar a conta Google.");
    }

    const existingLink = store.googleAccountViewers.find((entry) => entry.viewerId === input.viewerId);
    if (existingLink && existingLink.googleAccountId !== input.googleAccountId) {
      throw new Error("Esse canal ja esta vinculado a outra conta Google.");
    }
    if (existingLink && existingLink.googleAccountId === input.googleAccountId) {
      throw new Error("Esse canal ja esta vinculado a essa conta Google.");
    }

    const link = buildGoogleAccountViewerLink({
      googleAccountId: input.googleAccountId,
      viewerId: input.viewerId,
    });
    store.googleAccountViewers.push(link);

    if (googleAccount.activeViewerId) consolidateDemoAccountEconomies(googleAccount.id, googleAccount.activeViewerId);

    viewer.googleUserId = googleAccount.googleUserId ?? viewer.googleUserId;
    viewer.email = googleAccount.email ?? viewer.email;
    viewer.avatarUrl = viewer.avatarUrl ?? googleAccount.avatarUrl ?? null;
    viewer.isLinked = true;
    viewer.excludeFromRanking = shouldExcludeFromRanking(googleAccount.email);
  } else {
    await db.transaction(async (tx) => {
      const [viewerRow, googleAccountRow, existingLinkRow] = await Promise.all([
        tx.select().from(users).where(eq(users.id, input.viewerId)).limit(1),
        tx.select().from(googleAccounts).where(eq(googleAccounts.id, input.googleAccountId)).limit(1),
        tx
          .select()
          .from(googleAccountViewers)
          .where(eq(googleAccountViewers.viewerId, input.viewerId))
          .limit(1),
      ]);

      if (!googleAccountRow[0]) {
        throw new Error("Conta Google nao encontrada.");
      }
      if (!viewerRow[0]) {
        throw new Error("Canal do YouTube nao encontrado.");
      }
      if (isSyntheticYoutubeChannelId(viewerRow[0].youtubeChannelId)) {
        throw new Error("Escolha um canal real do YouTube para adicionar a conta Google.");
      }
      if (existingLinkRow[0] && existingLinkRow[0].googleAccountId !== input.googleAccountId) {
        throw new Error("Esse canal ja esta vinculado a outra conta Google.");
      }
      if (existingLinkRow[0] && existingLinkRow[0].googleAccountId === input.googleAccountId) {
        throw new Error("Esse canal ja esta vinculado a essa conta Google.");
      }

      const link = buildGoogleAccountViewerLink({
        googleAccountId: input.googleAccountId,
        viewerId: input.viewerId,
      });

      await tx.insert(googleAccountViewers).values({
        id: link.id,
        googleAccountId: link.googleAccountId,
        viewerId: link.viewerId,
        createdAt: new Date(link.createdAt),
      });

      if (googleAccountRow[0].activeViewerId) await consolidateAccountEconomies(tx, input.googleAccountId, googleAccountRow[0].activeViewerId);

      await tx
        .update(users)
        .set({
          googleUserId: googleAccountRow[0].googleUserId ?? viewerRow[0].googleUserId,
          email: googleAccountRow[0].email ?? viewerRow[0].email,
          avatarUrl: viewerRow[0].avatarUrl ?? googleAccountRow[0].avatarUrl ?? null,
          isLinked: true,
          excludeFromRanking: shouldExcludeFromRanking(googleAccountRow[0].email),
        })
        .where(eq(users.id, input.viewerId));
    });
  }

  const updatedDirectory = await listAdminViewerDirectory();
  const updatedViewer = updatedDirectory.find((entry) => entry.id === input.viewerId);
  if (!updatedViewer) {
    throw new Error("O canal foi adicionado, mas nao consegui recarregar o usuario final.");
  }

  return {
    googleAccountId: input.googleAccountId,
    viewerId: input.viewerId,
    viewer: updatedViewer,
  };
}
