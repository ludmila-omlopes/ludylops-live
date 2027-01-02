import { randomUUID } from "node:crypto";

import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { DEFAULT_CREATOR_ID } from "@/lib/creators/defaults";
import { getDb } from "@/lib/db/client";
import { createLedgerEntry, getBalance, getDemoStore, getDemoViewerById } from "@/lib/db/demo-store";
import { getPipetzPricing } from "@/lib/db/pipetz-pricing";
import { spendPipetz } from "@/lib/db/pipetz-wallet";
import { users, videoSuggestionBoosts, videoSuggestions } from "@/lib/db/schema";
import { serializeViewer, withViewerById } from "@/lib/db/viewers";
import { isDemoMode } from "@/lib/env";
import type {
  VideoSuggestionBoostRecord,
  VideoSuggestionRecord,
  VideoSuggestionWithMeta,
  ViewerRecord,
} from "@/lib/types";
import { normalizeVideoSuggestionStatus } from "@/lib/video-suggestions/admin-actions";

function serializeVideoSuggestion(row: typeof videoSuggestions.$inferSelect): VideoSuggestionRecord {
  return {
    id: row.id,
    viewerId: row.viewerId,
    youtubeVideoId: row.youtubeVideoId,
    title: row.title,
    creatorName: row.creatorName,
    thumbnailUrl: row.thumbnailUrl,
    videoUrl: row.videoUrl,
    reason: row.reason ?? null,
    status: (row.status === "accepted" ? "reacted" : row.status) as VideoSuggestionRecord["status"],
    totalVotes: row.totalVotes,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function serializeVideoSuggestionBoost(
  row: typeof videoSuggestionBoosts.$inferSelect,
): VideoSuggestionBoostRecord {
  return {
    id: row.id,
    suggestionId: row.suggestionId,
    viewerId: row.viewerId,
    amount: row.amount,
    createdAt: row.createdAt.toISOString(),
  };
}

function buildVideoSuggestionWithMeta(params: {
  suggestion: VideoSuggestionRecord;
  viewer: ViewerRecord | null;
  boosts?: VideoSuggestionBoostRecord[];
}): VideoSuggestionWithMeta {
  const boosts = params.boosts ?? [];
  return {
    ...params.suggestion,
    status: normalizeVideoSuggestionStatus(params.suggestion.status),
    suggestedBy: params.viewer?.youtubeDisplayName ?? "Viewer",
    suggestedByYoutubeHandle: params.viewer?.youtubeHandle ?? null,
    viewerBoostTotal: boosts.reduce((sum, entry) => sum + entry.amount, 0),
  };
}

function listDemoVideoSuggestions(viewerId?: string | null) {
  const store = getDemoStore();
  const viewerBoosts = viewerId
    ? store.videoSuggestionBoosts.filter((entry) => entry.viewerId === viewerId)
    : [];

  return [...store.videoSuggestions]
    .sort((a, b) => {
      if (b.totalVotes !== a.totalVotes) {
        return b.totalVotes - a.totalVotes;
      }

      return +new Date(b.createdAt) - +new Date(a.createdAt);
    })
    .map((suggestion) =>
      buildVideoSuggestionWithMeta({
        suggestion,
        viewer: getDemoViewerById(store, suggestion.viewerId),
        boosts: viewerBoosts.filter((entry) => entry.suggestionId === suggestion.id),
      }),
    );
}

function isMissingVideoSuggestionSchemaError(error: unknown) {
  const tableNames = [
    '"video_suggestions"',
    '"video_suggestion_boosts"',
    "video_suggestions",
    "video_suggestion_boosts",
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
    const mentionsTables = tableNames.some((tableName) => normalized.includes(tableName));
    if (
      mentionsTables &&
      (normalized.includes("does not exist") ||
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

export async function listVideoSuggestions(viewerId?: string | null) {
  const db = getDb();

  if (isDemoMode || !db) {
    return listDemoVideoSuggestions(viewerId);
  }

  let suggestionRows: Array<typeof videoSuggestions.$inferSelect>;
  let boostRows: Array<typeof videoSuggestionBoosts.$inferSelect>;

  try {
    [suggestionRows, boostRows] = await Promise.all([
      // Community videos live in the same tables; the legacy flow only ever sees Ludylops'.
      db.select().from(videoSuggestions).where(eq(videoSuggestions.creatorId, DEFAULT_CREATOR_ID))
        .orderBy(desc(videoSuggestions.totalVotes), desc(videoSuggestions.createdAt)),
      viewerId
        ? db.select().from(videoSuggestionBoosts).where(and(eq(videoSuggestionBoosts.creatorId, DEFAULT_CREATOR_ID), eq(videoSuggestionBoosts.viewerId, viewerId)))
        : Promise.resolve([]),
    ]);
  } catch (error) {
    if (isMissingVideoSuggestionSchemaError(error)) {
      return listDemoVideoSuggestions(viewerId);
    }
    throw error;
  }

  const serializedSuggestions = suggestionRows.map(serializeVideoSuggestion);
  const viewerIds = [...new Set(serializedSuggestions.map((entry) => entry.viewerId))];
  const suggestionViewers = viewerIds.length
    ? await db.select().from(users).where(inArray(users.id, viewerIds))
    : [];
  const viewerMap = new Map(suggestionViewers.map((row) => [row.id, serializeViewer(row)]));
  const serializedBoosts = boostRows.map(serializeVideoSuggestionBoost);
  const boostsBySuggestion = new Map<string, VideoSuggestionBoostRecord[]>();
  for (const boost of serializedBoosts) {
    const entries = boostsBySuggestion.get(boost.suggestionId);
    if (entries) entries.push(boost);
    else boostsBySuggestion.set(boost.suggestionId, [boost]);
  }

  return serializedSuggestions.map((suggestion) =>
    buildVideoSuggestionWithMeta({
      suggestion,
      viewer: viewerMap.get(suggestion.viewerId) ?? null,
      boosts: boostsBySuggestion.get(suggestion.id) ?? [],
    }),
  );
}

export async function listAdminVideoSuggestions() {
  return listVideoSuggestions();
}

export async function createVideoSuggestion(input: {
  viewerId: string;
  youtubeVideoId: string;
  title: string;
  creatorName: string;
  thumbnailUrl: string;
  videoUrl: string;
  reason?: string | null;
  source?: string;
}) {
  const viewer = await withViewerById(input.viewerId);
  if (!viewer) {
    throw new Error("Viewer nao encontrado.");
  }

  const youtubeVideoId = input.youtubeVideoId.trim();
  const title = input.title.trim();
  const creatorName = input.creatorName.trim();
  const thumbnailUrl = input.thumbnailUrl.trim();
  const videoUrl = input.videoUrl.trim();
  const reason = input.reason?.trim() || null;
  if (!youtubeVideoId || !title || !creatorName || !thumbnailUrl || !videoUrl) {
    throw new Error("invalid_youtube_video");
  }

  const source = input.source ?? "web";
  const suggestionId = randomUUID();
  const creationCost = (await getPipetzPricing()).videoSuggestionCost;
  const db = getDb();
  if (isDemoMode || !db) {
    const store = getDemoStore();
    const duplicate = store.videoSuggestions.find(
      (entry) => entry.youtubeVideoId === youtubeVideoId && (entry.status === "open" || entry.status === "accepted"),
    );
    if (duplicate) {
      throw new Error("suggestion_already_exists");
    }

    const balance = getBalance(store, input.viewerId);
    if (balance.currentBalance < creationCost) {
      throw new Error("saldo_insuficiente");
    }

    const createdAt = new Date().toISOString();
    balance.currentBalance -= creationCost;
    balance.lifetimeSpent += creationCost;
    balance.lastSyncedAt = createdAt;

    const suggestion: VideoSuggestionRecord = {
      id: suggestionId,
      viewerId: input.viewerId,
      youtubeVideoId,
      title,
      creatorName,
      thumbnailUrl,
      videoUrl,
      reason,
      status: "open",
      totalVotes: 0,
      createdAt,
      updatedAt: createdAt,
    };
    store.videoSuggestions.unshift(suggestion);

    createLedgerEntry(store, {
      viewerId: input.viewerId,
      kind: "video_suggestion_creation",
      amount: -creationCost,
      source,
      externalEventId: null,
      metadata: { suggestionId, youtubeVideoId, cost: creationCost },
      createdAt,
    });

    return buildVideoSuggestionWithMeta({ suggestion, viewer, boosts: [] });
  }

  const createdAt = new Date();
  await db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(videoSuggestions)
      .where(and(eq(videoSuggestions.creatorId, DEFAULT_CREATOR_ID), eq(videoSuggestions.youtubeVideoId, youtubeVideoId), inArray(videoSuggestions.status, ["open", "accepted"])))
      .limit(1);
    if (existing) {
      throw new Error("suggestion_already_exists");
    }

    await spendPipetz(tx, {
      viewerId: input.viewerId,
      kind: "video_suggestion_creation",
      amount: creationCost,
      source,
      metadata: { suggestionId, youtubeVideoId, cost: creationCost },
      createdAt,
    });

    await tx.insert(videoSuggestions).values({
      id: suggestionId,
      creatorId: DEFAULT_CREATOR_ID,
      viewerId: input.viewerId,
      youtubeVideoId,
      title,
      creatorName,
      thumbnailUrl,
      videoUrl,
      reason,
      status: "open",
      totalVotes: 0,
      createdAt,
      updatedAt: createdAt,
    });
  });

  const created = (await listVideoSuggestions(input.viewerId)).find((entry) => entry.id === suggestionId);
  if (!created) {
    throw new Error("Falha ao criar sugestao.");
  }
  return created;
}

export async function boostVideoSuggestion(input: {
  suggestionId: string;
  viewerId: string;
  amount: number;
  source: string;
}) {
  if (!Number.isInteger(input.amount) || input.amount <= 0) {
    throw new Error("invalid_amount");
  }

  const viewer = await withViewerById(input.viewerId);
  if (!viewer) {
    throw new Error("Viewer nao encontrado.");
  }

  const db = getDb();
  if (isDemoMode || !db) {
    const store = getDemoStore();
    const suggestion = store.videoSuggestions.find((entry) => entry.id === input.suggestionId);
    if (!suggestion) {
      throw new Error("suggestion_not_found");
    }
    if (suggestion.status !== "open") {
      throw new Error("suggestion_not_open");
    }

    const balance = getBalance(store, input.viewerId);
    if (balance.currentBalance < input.amount) {
      throw new Error("saldo_insuficiente");
    }

    const now = new Date().toISOString();
    balance.currentBalance -= input.amount;
    balance.lifetimeSpent += input.amount;
    balance.lastSyncedAt = now;

    suggestion.totalVotes += input.amount;
    suggestion.updatedAt = now;

    const boost: VideoSuggestionBoostRecord = {
      id: randomUUID(),
      suggestionId: suggestion.id,
      viewerId: input.viewerId,
      amount: input.amount,
      createdAt: now,
    };
    store.videoSuggestionBoosts.unshift(boost);

    createLedgerEntry(store, {
      viewerId: input.viewerId,
      kind: "video_suggestion_boost",
      amount: -input.amount,
      source: input.source,
      externalEventId: null,
      metadata: { suggestionId: suggestion.id },
      createdAt: now,
    });

    return buildVideoSuggestionWithMeta({
      suggestion,
      viewer: getDemoViewerById(store, suggestion.viewerId),
      boosts: store.videoSuggestionBoosts.filter(
        (entry) => entry.viewerId === input.viewerId && entry.suggestionId === suggestion.id,
      ),
    });
  }

  await db.transaction(async (tx) => {
    const [suggestion] = await tx
      .select()
      .from(videoSuggestions)
      .where(and(eq(videoSuggestions.creatorId, DEFAULT_CREATOR_ID), eq(videoSuggestions.id, input.suggestionId)))
      .limit(1);
    if (!suggestion) {
      throw new Error("suggestion_not_found");
    }
    if (suggestion.status !== "open") {
      throw new Error("suggestion_not_open");
    }

    const now = new Date();
    await spendPipetz(tx, {
      viewerId: input.viewerId,
      kind: "video_suggestion_boost",
      amount: input.amount,
      source: input.source,
      metadata: { suggestionId: input.suggestionId },
      createdAt: now,
    });

    await tx.insert(videoSuggestionBoosts).values({
      id: randomUUID(),
      creatorId: DEFAULT_CREATOR_ID,
      suggestionId: input.suggestionId,
      viewerId: input.viewerId,
      amount: input.amount,
      createdAt: now,
    });

    await tx
      .update(videoSuggestions)
      .set({
        totalVotes: sql`${videoSuggestions.totalVotes} + ${input.amount}`,
        updatedAt: now,
      })
      .where(and(eq(videoSuggestions.creatorId, DEFAULT_CREATOR_ID), eq(videoSuggestions.id, input.suggestionId)));
  });

  const updated = (await listVideoSuggestions(input.viewerId)).find((entry) => entry.id === input.suggestionId);
  if (!updated) {
    throw new Error("suggestion_not_found");
  }
  return updated;
}

export async function updateVideoSuggestionStatus(input: {
  suggestionId: string;
  status: VideoSuggestionRecord["status"];
}) {
  const db = getDb();

  if (isDemoMode || !db) {
    const store = getDemoStore();
    const suggestion = store.videoSuggestions.find((entry) => entry.id === input.suggestionId);
    if (!suggestion) {
      throw new Error("suggestion_not_found");
    }
    suggestion.status = input.status;
    suggestion.updatedAt = new Date().toISOString();
    return buildVideoSuggestionWithMeta({
      suggestion,
      viewer: getDemoViewerById(store, suggestion.viewerId),
    });
  }

  const updatedAt = new Date();
  let updated: typeof videoSuggestions.$inferSelect | undefined;

  try {
    [updated] = await db
      .update(videoSuggestions)
      .set({
        status: input.status,
        updatedAt,
      })
      .where(and(eq(videoSuggestions.creatorId, DEFAULT_CREATOR_ID), eq(videoSuggestions.id, input.suggestionId)))
      .returning();
  } catch (error) {
    if (input.status !== "reacted") {
      throw error;
    }

    [updated] = await db
      .update(videoSuggestions)
      .set({
        status: "accepted",
        updatedAt,
      })
      .where(and(eq(videoSuggestions.creatorId, DEFAULT_CREATOR_ID), eq(videoSuggestions.id, input.suggestionId)))
      .returning();
  }

  if (!updated) {
    throw new Error("suggestion_not_found");
  }

  const result = (await listAdminVideoSuggestions()).find((entry) => entry.id === input.suggestionId);
  if (!result) {
    throw new Error("suggestion_not_found");
  }
  return result;
}
