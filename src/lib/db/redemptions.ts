import { randomUUID } from "node:crypto";

import { and, desc, eq, gt, inArray, sql } from "drizzle-orm";
import { DEFAULT_CREATOR_ID } from "@/lib/creators/defaults";
import { getCatalog } from "@/lib/db/catalog";
import { getDb } from "@/lib/db/client";
import { createLedgerEntry, getBalance, getDemoStore } from "@/lib/db/demo-store";
import { refundPipetz, spendPipetz } from "@/lib/db/pipetz-wallet";
import { bridgeClients, catalogItems, redemptions, users } from "@/lib/db/schema";
import { getViewerPoints } from "@/lib/db/viewers";
import { isDemoMode } from "@/lib/env";
import { evaluateRedeemability } from "@/lib/redemptions/service";
import type { CatalogItemRecord, RedemptionRecord } from "@/lib/types";

export async function redeemItem({
  viewerId,
  itemId,
  source,
}: {
  viewerId: string;
  itemId: string;
  source: string;
}) {
  const dashboard = await getViewerPoints(viewerId);
  if (!dashboard) {
    throw new Error("Viewer not found.");
  }
  if (!dashboard.viewer.isLinked) {
    throw new Error("Conta ainda nao vinculada ao chat.");
  }

  const db = getDb();
  if (isDemoMode || !db) {
    const store = getDemoStore();
    const item = store.catalog.find((entry) => entry.id === itemId);
    if (!item) {
      throw new Error("Item nao encontrado.");
    }

    const recentViewer = store.redemptions
      .filter((entry) => entry.catalogItemId === itemId && entry.viewerId === dashboard.viewer.id)
      .sort((a, b) => +new Date(b.queuedAt) - +new Date(a.queuedAt));
    const recentGlobal = store.redemptions
      .filter((entry) => entry.catalogItemId === itemId)
      .sort((a, b) => +new Date(b.queuedAt) - +new Date(a.queuedAt));

    const validation = evaluateRedeemability({
      item,
      balance: dashboard.balance.currentBalance,
      recentViewerRedemptions: recentViewer,
      recentGlobalRedemptions: recentGlobal,
    });

    if (!validation.canRedeem) {
      throw new Error(validation.reason);
    }

    const balance = getBalance(store, dashboard.viewer.id);
    balance.currentBalance -= item.cost;
    balance.lifetimeSpent += item.cost;
    balance.lastSyncedAt = new Date().toISOString();

    if (item.stock !== null) {
      item.stock -= 1;
    }

    createLedgerEntry(store, {
      viewerId: dashboard.viewer.id,
      kind: "redemption_debit",
      amount: -item.cost,
      source,
      externalEventId: null,
      metadata: { itemId },
    });

    const redemption: RedemptionRecord = {
      id: randomUUID(),
      viewerId: dashboard.viewer.id,
      catalogItemId: item.id,
      status: "queued",
      costAtPurchase: item.cost,
      requestSource: source,
      idempotencyKey: randomUUID(),
      bridgeAttemptCount: 0,
      claimedByBridgeId: null,
      queuedAt: new Date().toISOString(),
      executedAt: null,
      failedAt: null,
      failureReason: null,
    };
    store.redemptions.unshift(redemption);
    return redemption;
  }

  const item = (await getCatalog()).find((entry) => entry.id === itemId);
  if (!item) {
    throw new Error("Item nao encontrado.");
  }

  const recentHistory = await db
    .select()
    .from(redemptions)
    .where(eq(redemptions.catalogItemId, itemId))
    .orderBy(desc(redemptions.queuedAt));
  const recentViewer = recentHistory
    .filter((entry) => entry.viewerId === dashboard.viewer.id)
    .map((entry) => ({
      ...entry,
      status: entry.status as RedemptionRecord["status"],
      claimedByBridgeId: entry.claimedByBridgeId,
      claimedAt: entry.claimedAt?.toISOString() ?? null,
      queuedAt: entry.queuedAt.toISOString(),
      executedAt: entry.executedAt?.toISOString() ?? null,
      failedAt: entry.failedAt?.toISOString() ?? null,
    }));
  const recentGlobal = recentHistory.map((entry) => ({
    ...entry,
    status: entry.status as RedemptionRecord["status"],
    claimedByBridgeId: entry.claimedByBridgeId,
    claimedAt: entry.claimedAt?.toISOString() ?? null,
    queuedAt: entry.queuedAt.toISOString(),
    executedAt: entry.executedAt?.toISOString() ?? null,
    failedAt: entry.failedAt?.toISOString() ?? null,
  }));

  const validation = evaluateRedeemability({
    item,
    balance: dashboard.balance.currentBalance,
    recentViewerRedemptions: recentViewer,
    recentGlobalRedemptions: recentGlobal,
  });

  if (!validation.canRedeem) {
    throw new Error(validation.reason);
  }

  const redemption: RedemptionRecord = {
    id: randomUUID(),
    viewerId: dashboard.viewer.id,
    catalogItemId: item.id,
    status: "queued",
    costAtPurchase: item.cost,
    requestSource: source,
    idempotencyKey: randomUUID(),
    bridgeAttemptCount: 0,
    claimedByBridgeId: null,
    queuedAt: new Date().toISOString(),
    executedAt: null,
    failedAt: null,
    failureReason: null,
  };

  await db.transaction(async (tx) => {
    await tx.insert(redemptions).values({
      id: redemption.id,
      viewerId: redemption.viewerId,
      catalogItemId: redemption.catalogItemId,
      status: redemption.status,
      costAtPurchase: redemption.costAtPurchase,
      requestSource: redemption.requestSource,
      idempotencyKey: redemption.idempotencyKey,
      bridgeAttemptCount: 0,
      claimedByBridgeId: null,
      queuedAt: new Date(redemption.queuedAt),
    });

    await spendPipetz(tx, {
      viewerId: dashboard.viewer.id,
      kind: "redemption_debit",
      amount: item.cost,
      source,
      metadata: { itemId },
    });


    if (item.stock !== null) {
      const [stocked] = await tx
        .update(catalogItems)
        .set({
          stock: sql`${catalogItems.stock} - 1`,
        })
        .where(and(eq(catalogItems.id, item.id), gt(catalogItems.stock, 0)))
        .returning({ id: catalogItems.id });

      if (!stocked) {
        throw new Error("sem_estoque");
      }
    }
  });

  return redemption;
}

export async function listAdminRedemptions() {
  const db = getDb();
  if (isDemoMode || !db) {
    const store = getDemoStore();
    return [...store.redemptions].sort((a, b) => +new Date(b.queuedAt) - +new Date(a.queuedAt)).slice(0, 100).map((entry) => ({
      ...entry,
      itemName: store.catalog.find((item) => item.id === entry.catalogItemId)?.name ?? entry.catalogItemId,
      viewerName: store.viewers.find((viewer) => viewer.id === entry.viewerId)?.youtubeDisplayName ?? entry.viewerId,
    }));
  }

  const rows = await db.select({ redemption: redemptions, itemName: catalogItems.name, viewerName: users.youtubeDisplayName })
    .from(redemptions)
    .leftJoin(catalogItems, eq(catalogItems.id, redemptions.catalogItemId))
    .leftJoin(users, eq(users.id, redemptions.viewerId))
    .where(eq(redemptions.creatorId, DEFAULT_CREATOR_ID))
    .orderBy(desc(redemptions.queuedAt), desc(redemptions.id)).limit(100);
  return rows.map(({ redemption: entry, itemName, viewerName }) => ({
    ...entry,
    itemName: itemName ?? entry.catalogItemId,
    viewerName: viewerName ?? entry.viewerId,
    status: entry.status as RedemptionRecord["status"],
    claimedByBridgeId: entry.claimedByBridgeId,
    claimedAt: entry.claimedAt?.toISOString() ?? null,
    queuedAt: entry.queuedAt.toISOString(),
    executedAt: entry.executedAt?.toISOString() ?? null,
    failedAt: entry.failedAt?.toISOString() ?? null,
  }));
}

export async function getBridgeStatus() {
  const db = getDb();
  if (isDemoMode || !db) {
    return getDemoStore().bridgeClients;
  }
  const rows = await db.select().from(bridgeClients).orderBy(desc(bridgeClients.lastSeenAt));
  return rows.map((entry) => ({
    id: entry.id,
    machineKey: entry.machineKey,
    label: entry.label,
    lastSeenAt: entry.lastSeenAt.toISOString(),
  }));
}

export async function bridgeHeartbeat(input: {
  bridgeId: string;
  machineKey: string;
  label: string;
}) {
  const db = getDb();
  if (isDemoMode || !db) {
    const store = getDemoStore();
    const existing = store.bridgeClients.find((entry) => entry.id === input.bridgeId);
    if (existing) {
      existing.lastSeenAt = new Date().toISOString();
      existing.machineKey = input.machineKey;
      existing.label = input.label;
      return existing;
    }
    const created = {
      id: input.bridgeId,
      machineKey: input.machineKey,
      label: input.label,
      lastSeenAt: new Date().toISOString(),
    };
    store.bridgeClients.unshift(created);
    return created;
  }

  await db
    .insert(bridgeClients)
    .values({
      id: input.bridgeId,
      machineKey: input.machineKey,
      label: input.label,
      lastSeenAt: new Date(),
    })
    .onConflictDoUpdate({
      target: bridgeClients.id,
      set: {
        machineKey: input.machineKey,
        label: input.label,
        lastSeenAt: new Date(),
      },
    });
}

export async function bridgePull() {
  const db = getDb();
  if (isDemoMode || !db) {
    const store = getDemoStore();
    return store.redemptions
      .filter((entry) => entry.status === "queued")
      .slice(0, 10)
      .map((entry) => ({
        ...entry,
        item: store.catalog.find((item) => item.id === entry.catalogItemId) ?? null,
        viewer: store.viewers.find((viewer) => viewer.id === entry.viewerId) ?? null,
      }));
  }

  const rows = await db
    .select({
      id: redemptions.id,
      viewerId: redemptions.viewerId,
      catalogItemId: redemptions.catalogItemId,
      status: redemptions.status,
      costAtPurchase: redemptions.costAtPurchase,
      requestSource: redemptions.requestSource,
      idempotencyKey: redemptions.idempotencyKey,
      bridgeAttemptCount: redemptions.bridgeAttemptCount,
      claimedByBridgeId: redemptions.claimedByBridgeId,
      queuedAt: redemptions.queuedAt,
      executedAt: redemptions.executedAt,
      failedAt: redemptions.failedAt,
      failureReason: redemptions.failureReason,
      itemName: catalogItems.name,
      itemType: catalogItems.type,
      itemAction: catalogItems.streamerbotActionRef,
      itemArgs: catalogItems.streamerbotArgsTemplate,
      itemPreviewImageUrl: catalogItems.previewImageUrl,
      itemAccentColor: catalogItems.accentColor,
      itemSlug: catalogItems.slug,
      viewerDisplayName: users.youtubeDisplayName,
      viewerChannelId: users.youtubeChannelId,
    })
    .from(redemptions)
    .innerJoin(catalogItems, eq(redemptions.catalogItemId, catalogItems.id))
    .innerJoin(users, eq(redemptions.viewerId, users.id))
    .where(eq(redemptions.status, "queued"))
    .orderBy(redemptions.queuedAt)
    .limit(10);

  return rows.map((entry) => ({
    id: entry.id,
    viewerId: entry.viewerId,
    catalogItemId: entry.catalogItemId,
    status: entry.status as RedemptionRecord["status"],
    costAtPurchase: entry.costAtPurchase,
    requestSource: entry.requestSource,
    idempotencyKey: entry.idempotencyKey,
    bridgeAttemptCount: entry.bridgeAttemptCount,
    claimedByBridgeId: entry.claimedByBridgeId,
    queuedAt: entry.queuedAt.toISOString(),
    executedAt: entry.executedAt?.toISOString() ?? null,
    failedAt: entry.failedAt?.toISOString() ?? null,
    failureReason: entry.failureReason,
    item: {
      id: entry.catalogItemId,
      slug: entry.itemSlug,
      name: entry.itemName,
      description: "",
      type: entry.itemType as CatalogItemRecord["type"],
      cost: entry.costAtPurchase,
      isActive: true,
      globalCooldownSeconds: 0,
      viewerCooldownSeconds: 0,
      stock: null,
      previewImageUrl: entry.itemPreviewImageUrl,
      accentColor: entry.itemAccentColor,
      isFeatured: false,
      streamerbotActionRef: entry.itemAction,
      streamerbotArgsTemplate: entry.itemArgs as Record<string, unknown>,
    },
    viewer: {
      id: entry.viewerId,
      googleUserId: null,
      email: null,
      youtubeChannelId: entry.viewerChannelId,
      youtubeDisplayName: entry.viewerDisplayName,
      avatarUrl: null,
      isLinked: true,
      excludeFromRanking: false,
      createdAt: new Date().toISOString(),
    },
  }));
}

export async function bridgeClaim(redemptionId: string, bridgeId: string) {
  const db = getDb();
  if (isDemoMode || !db) {
    const store = getDemoStore();
    const redemption = store.redemptions.find((entry) => entry.id === redemptionId);
    if (!redemption || redemption.status !== "queued") {
      return null;
    }
    redemption.status = "executing";
    redemption.claimedByBridgeId = bridgeId;
    redemption.claimedAt = new Date().toISOString();
    redemption.bridgeAttemptCount += 1;
    return redemption;
  }

  const [claimed] = await db
    .update(redemptions)
    .set({
      status: "executing",
      claimedByBridgeId: bridgeId,
      claimedAt: new Date(),
      bridgeAttemptCount: sql`${redemptions.bridgeAttemptCount} + 1`,
    })
    .where(and(eq(redemptions.id, redemptionId), eq(redemptions.creatorId, DEFAULT_CREATOR_ID), eq(redemptions.status, "queued")))
    .returning();

  return claimed ?? null;
}

export async function bridgeComplete(redemptionId: string, executionNote?: string) {
  const db = getDb();
  if (isDemoMode || !db) {
    const store = getDemoStore();
    const redemption = store.redemptions.find((entry) => entry.id === redemptionId);
    if (!redemption) {
      return null;
    }
    if (redemption.status === "completed") {
      return redemption;
    }
    if (redemption.status !== "executing") {
      return null;
    }
    redemption.status = "completed";
    redemption.executedAt = new Date().toISOString();
    redemption.executionNote = executionNote ?? null;
    return redemption;
  }

  const [completed] = await db
    .update(redemptions)
    .set({
      status: "completed",
      executedAt: new Date(),
      executionNote: executionNote ?? null,
    })
    .where(and(eq(redemptions.id, redemptionId), eq(redemptions.creatorId, DEFAULT_CREATOR_ID), eq(redemptions.status, "executing")))
    .returning();

  if (completed) {
    return completed;
  }
  const [redemption] = await db.select().from(redemptions).where(and(eq(redemptions.id, redemptionId), eq(redemptions.creatorId, DEFAULT_CREATOR_ID))).limit(1);
  return redemption?.status === "completed" ? redemption : null;
}

export async function bridgeFail(redemptionId: string, failureReason: string) {
  const db = getDb();
  if (isDemoMode || !db) {
    const store = getDemoStore();
    const redemption = store.redemptions.find((entry) => entry.id === redemptionId);
    if (!redemption) {
      return null;
    }
    if (!["queued", "executing"].includes(redemption.status)) {
      return redemption.status === "failed" || redemption.status === "completed" || redemption.status === "cancelled"
        ? redemption
        : null;
    }

    redemption.status = "failed";
    redemption.failedAt = new Date().toISOString();
    redemption.failureReason = failureReason;

    const balance = getBalance(store, redemption.viewerId);
    balance.currentBalance += redemption.costAtPurchase;
    balance.lastSyncedAt = new Date().toISOString();

    createLedgerEntry(store, {
      viewerId: redemption.viewerId,
      kind: "redemption_refund",
      amount: redemption.costAtPurchase,
      source: "bridge",
      externalEventId: `redemption_refund:${redemptionId}`,
      metadata: { redemptionId, failureReason },
    });
    return redemption;
  }

  const [redemption] = await db.select().from(redemptions).where(and(eq(redemptions.id, redemptionId), eq(redemptions.creatorId, DEFAULT_CREATOR_ID))).limit(1);
  if (!redemption) {
    return null;
  }

  await db.transaction(async (tx) => {
    const [failed] = await tx
      .update(redemptions)
      .set({
        status: "failed",
        failedAt: new Date(),
        failureReason,
      })
      .where(
        and(
          eq(redemptions.id, redemptionId),
          eq(redemptions.creatorId, DEFAULT_CREATOR_ID),
          inArray(redemptions.status, ["queued", "executing"]),
        ),
      )
      .returning();

    if (!failed) {
      return;
    }

    await refundPipetz(tx, {
      viewerId: redemption.viewerId,
      kind: "redemption_refund",
      amount: redemption.costAtPurchase,
      source: "bridge",
      externalEventId: `redemption_refund:${redemptionId}`,
      metadata: { redemptionId, failureReason },
    });
  });

  const [updated] = await db.select().from(redemptions).where(and(eq(redemptions.id, redemptionId), eq(redemptions.creatorId, DEFAULT_CREATOR_ID))).limit(1);
  return updated ?? null;
}
