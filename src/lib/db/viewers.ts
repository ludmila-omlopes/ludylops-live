import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { openPipetzWallet } from "@/lib/db/pipetz-wallet";
import { googleAccounts, googleAccountViewers, users, viewerBalances } from "@/lib/db/schema";
import { adminEmails, isDemoMode } from "@/lib/env";
import { normalizeYoutubeHandle } from "@/lib/youtube/identity";
import type { GoogleAccountRecord, GoogleAccountViewerRecord, ViewerRecord } from "@/lib/types";
import {
  getBalance,
  getDemoStore,
  getDemoViewerById,
  getDemoViewerByYoutubeChannelId,
  getDemoViewerGoogleAccountLink,
} from "@/lib/db/demo-store";

/** Who a viewer is: finding, creating and joining the identities of one person, and their pipetz balance. */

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
