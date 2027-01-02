import { randomUUID } from "node:crypto";

import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { DEFAULT_CREATOR_ID } from "@/lib/creators/defaults";
import { getDb } from "@/lib/db/client";
import { createLedgerEntry, getBalance, getDemoStore, getDemoViewerById } from "@/lib/db/demo-store";
import {
  PIPETZ_PRICING_SETTING_SCOPE_TYPE,
  getPipetzPricing,
  isMissingStreamerbotCountersTableError,
} from "@/lib/db/pipetz-pricing";
import { spendPipetz } from "@/lib/db/pipetz-wallet";
import {
  gameSuggestionBoosts,
  gameSuggestions,
  psPlusCatalogItems,
  psPlusCatalogSyncState,
  streamerbotCounters,
  users,
} from "@/lib/db/schema";
import { serializeViewer, withViewerById } from "@/lib/db/viewers";
import { adminEmails, env, isDemoMode } from "@/lib/env";
import { resolveHowLongToBeatGame } from "@/lib/howlongtobeat";
import { buildHowLongToBeatColumns } from "@/lib/howlongtobeat-columns";
import {
  PS_PLUS_DELUXE_REGION,
  PS_PLUS_DELUXE_TIER,
  type PsPlusCatalogItem,
  fetchPsPlusDeluxeCatalog,
  findBestPsPlusCatalogMatch,
  normalizePsPlusGameName,
} from "@/lib/playstation/ps-plus";
import {
  STEAM_DEFAULT_COUNTRY_CODE,
  STEAM_DEFAULT_LANGUAGE,
  type SteamPriceResolution,
  resolveSteamGamePrice,
} from "@/lib/steam/store";
import type {
  GameSteamStoreRecord,
  GameSuggestionAppliedBoostModifier,
  GameSuggestionBoostRecord,
  GameSuggestionBoostSettingsRecord,
  GameSuggestionRecord,
  GameSuggestionWithMeta,
  StreamerbotCounterRecord,
  ViewerRecord,
} from "@/lib/types";
import { slugify } from "@/lib/utils";

const HOWLONGTOBEAT_CACHE_TTL_MS = 1000 * 60 * 60 * 24 * 30;

const HOWLONGTOBEAT_MISSING_CACHE_TTL_MS = 1000 * 60 * 15;

const HOWLONGTOBEAT_REFRESH_BATCH_LIMIT = 8;

const GAME_SUGGESTION_BOOST_SETTING_SCOPE_KEY = "game_suggestion_boosts";

const GAME_SUGGESTION_BOOST_SETTING_KEYS = {
  ownedGameMultiplier: "game_boost_owned",
  psPlusMultiplier: "game_boost_ps_plus",
  shortGameMultiplier: "game_boost_short_game",
  adminSuggestionMultiplier: "game_boost_admin",
} as const;

const GAME_SUGGESTION_BOOST_MULTIPLIER_STORAGE_FACTOR = 100;

const PS_PLUS_SYNC_INTERVAL_MS = 24 * 60 * 60 * 1000;

const STEAM_PRICE_SYNC_INTERVAL_MS = 24 * 60 * 60 * 1000;

const STEAM_PRICE_REFRESH_BATCH_LIMIT = 20;

const DEFAULT_GAME_SUGGESTION_BOOST_SETTINGS: GameSuggestionBoostSettingsRecord = {
  ownedGameMultiplier: 1,
  psPlusMultiplier: 1,
  shortGameMultiplier: 1,
  adminSuggestionMultiplier: 1,
  updatedAt: null,
  updatedBy: null,
};

function serializeGameSuggestionBoostSettingRow(
  row: StreamerbotCounterRecord | typeof streamerbotCounters.$inferSelect,
) {
  const metadata = row.metadata as Record<string, unknown>;

  return {
    multiplier: row.value / GAME_SUGGESTION_BOOST_MULTIPLIER_STORAGE_FACTOR,
    updatedAt: row.updatedAt instanceof Date ? row.updatedAt.toISOString() : row.updatedAt,
    updatedBy: typeof metadata.updatedBy === "string" ? metadata.updatedBy : null,
  };
}

function normalizeGameSuggestionBoostMultiplier(value: number) {
  if (!Number.isFinite(value) || value < 0 || value > 10) {
    throw new Error("invalid_multiplier");
  }

  return Math.round(value * GAME_SUGGESTION_BOOST_MULTIPLIER_STORAGE_FACTOR) /
    GAME_SUGGESTION_BOOST_MULTIPLIER_STORAGE_FACTOR;
}

export async function getGameSuggestionBoostSettings(): Promise<GameSuggestionBoostSettingsRecord> {
  const db = getDb();
  const keys = Object.values(GAME_SUGGESTION_BOOST_SETTING_KEYS) as string[];
  const settings = { ...DEFAULT_GAME_SUGGESTION_BOOST_SETTINGS };

  if (isDemoMode || !db) {
    for (const row of getDemoStore().streamerbotCounters.filter((entry) => keys.includes(entry.key))) {
      const serialized = serializeGameSuggestionBoostSettingRow(row);
      const field = Object.entries(GAME_SUGGESTION_BOOST_SETTING_KEYS).find(([, key]) => key === row.key)?.[0] as
        | keyof typeof GAME_SUGGESTION_BOOST_SETTING_KEYS
        | undefined;
      if (!field) {
        continue;
      }

      settings[field] = serialized.multiplier;
      settings.updatedAt = serialized.updatedAt;
      settings.updatedBy = serialized.updatedBy;
    }

    return settings;
  }

  try {
    const rows = await db.select().from(streamerbotCounters).where(inArray(streamerbotCounters.key, keys));
    for (const row of rows) {
      const serialized = serializeGameSuggestionBoostSettingRow(row);
      const field = Object.entries(GAME_SUGGESTION_BOOST_SETTING_KEYS).find(([, key]) => key === row.key)?.[0] as
        | keyof typeof GAME_SUGGESTION_BOOST_SETTING_KEYS
        | undefined;
      if (!field) {
        continue;
      }

      settings[field] = serialized.multiplier;
      settings.updatedAt = serialized.updatedAt;
      settings.updatedBy = serialized.updatedBy;
    }
  } catch (error) {
    if (!isMissingStreamerbotCountersTableError(error)) {
      throw error;
    }
  }

  return settings;
}

export async function updateGameSuggestionBoostSettings(input: {
  ownedGameMultiplier?: number;
  psPlusMultiplier: number;
  shortGameMultiplier: number;
  adminSuggestionMultiplier: number;
  updatedBy: string | null;
}): Promise<GameSuggestionBoostSettingsRecord> {
  const db = getDb();
  const updatedAt = new Date();
  const values = {
    ownedGameMultiplier: input.ownedGameMultiplier === undefined ? undefined : normalizeGameSuggestionBoostMultiplier(input.ownedGameMultiplier),
    psPlusMultiplier: normalizeGameSuggestionBoostMultiplier(input.psPlusMultiplier),
    shortGameMultiplier: normalizeGameSuggestionBoostMultiplier(input.shortGameMultiplier),
    adminSuggestionMultiplier: normalizeGameSuggestionBoostMultiplier(input.adminSuggestionMultiplier),
  };

  if (isDemoMode || !db) {
    const store = getDemoStore();
    for (const [field, key] of Object.entries(GAME_SUGGESTION_BOOST_SETTING_KEYS)) {
      const multiplier = values[field as keyof typeof values];
      if (multiplier === undefined) continue;
      const value = Math.round(multiplier * GAME_SUGGESTION_BOOST_MULTIPLIER_STORAGE_FACTOR);
      const existing = store.streamerbotCounters.find((entry) => entry.key === key);
      if (existing) {
        existing.value = value;
        existing.updatedAt = updatedAt.toISOString();
        existing.metadata = {
          ...existing.metadata,
          updatedBy: input.updatedBy,
        };
      } else {
        store.streamerbotCounters.push({
          key,
          scopeType: PIPETZ_PRICING_SETTING_SCOPE_TYPE,
          scopeKey: GAME_SUGGESTION_BOOST_SETTING_SCOPE_KEY,
          value,
          lastResetAt: null,
          updatedAt: updatedAt.toISOString(),
          metadata: {
            setting: field,
            scopeType: PIPETZ_PRICING_SETTING_SCOPE_TYPE,
            scopeKey: GAME_SUGGESTION_BOOST_SETTING_SCOPE_KEY,
            updatedBy: input.updatedBy,
          },
        });
      }
    }

    return getGameSuggestionBoostSettings();
  }

  await db.transaction(async (tx) => {
    for (const [field, key] of Object.entries(GAME_SUGGESTION_BOOST_SETTING_KEYS)) {
      const multiplier = values[field as keyof typeof values];
      if (multiplier === undefined) continue;
      const value = Math.round(multiplier * GAME_SUGGESTION_BOOST_MULTIPLIER_STORAGE_FACTOR);
      await tx
        .insert(streamerbotCounters)
        .values({
          key,
          value,
          lastResetAt: null,
          updatedAt,
          metadata: {
            setting: field,
            scopeType: PIPETZ_PRICING_SETTING_SCOPE_TYPE,
            scopeKey: GAME_SUGGESTION_BOOST_SETTING_SCOPE_KEY,
            updatedBy: input.updatedBy,
          },
        })
        .onConflictDoUpdate({
          target: streamerbotCounters.key,
          set: {
            value,
            updatedAt,
            metadata: {
              setting: field,
              scopeType: PIPETZ_PRICING_SETTING_SCOPE_TYPE,
              scopeKey: GAME_SUGGESTION_BOOST_SETTING_SCOPE_KEY,
              updatedBy: input.updatedBy,
            },
          },
        });
    }
  });

  return getGameSuggestionBoostSettings();
}

function serializeGameSuggestion(row: typeof gameSuggestions.$inferSelect): GameSuggestionRecord {
  const platforms = Array.isArray(row.platforms) ? row.platforms : [];
  const genres = Array.isArray(row.genres) ? row.genres : [];
  const hltbFetchedAt = row.hltbFetchedAt ?? null;
  const steamStore = serializeSteamStore(row);

  return {
    id: row.id,
    viewerId: row.viewerId,
    slug: row.slug,
    name: row.name,
    description: row.description ?? null,
    linkUrl: row.linkUrl ?? null,
    igdbId: row.igdbId ?? null,
    canonicalName: row.canonicalName ?? null,
    coverImageUrl: row.coverImageUrl ?? null,
    releaseYear: row.releaseYear ?? null,
    platforms: platforms.filter((entry): entry is string => typeof entry === "string"),
    genres: genres.filter((entry): entry is string => typeof entry === "string"),
    howLongToBeat: hltbFetchedAt
      ? {
          id: row.hltbId ?? null,
          name: row.hltbName ?? null,
          mainStoryMinutes: row.hltbMainStoryMinutes ?? null,
          mainExtraMinutes: row.hltbMainExtraMinutes ?? null,
          completionistMinutes: row.hltbCompletionistMinutes ?? null,
          similarity: typeof row.hltbSimilarity === "number" ? row.hltbSimilarity / 100 : null,
          fetchedAt: hltbFetchedAt.toISOString(),
        }
      : null,
    isOwned: row.isOwned,
    psPlusAvailable: row.psPlusAvailable,
    psPlusRegion: row.psPlusRegion ?? null,
    psPlusTier: row.psPlusTier ?? null,
    psPlusProductId: row.psPlusProductId ?? null,
    psPlusTitleId: row.psPlusTitleId ?? null,
    psPlusProductUrl: row.psPlusProductUrl ?? null,
    psPlusCheckedAt: row.psPlusCheckedAt?.toISOString() ?? null,
    psPlusLastSeenAt: row.psPlusLastSeenAt?.toISOString() ?? null,
    steamStore,
    status: row.status as GameSuggestionRecord["status"],
    totalVotes: row.totalVotes,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function serializeSteamStore(row: typeof gameSuggestions.$inferSelect): GameSteamStoreRecord | null {
  if (!row.steamAppId || !row.steamName || !row.steamStoreUrl || !row.steamCheckedAt) {
    return null;
  }

  return {
    appId: row.steamAppId,
    name: row.steamName,
    storeUrl: row.steamStoreUrl,
    currency: row.steamCurrency ?? null,
    initialPriceCents: row.steamInitialPrice ?? null,
    finalPriceCents: row.steamFinalPrice ?? null,
    discountPercent: row.steamDiscountPercent ?? null,
    isFree: row.steamIsFree,
    matchConfidence: row.steamMatchConfidence ?? "exact_name",
    checkedAt: row.steamCheckedAt.toISOString(),
    lastPriceAt: row.steamLastPriceAt?.toISOString() ?? null,
  };
}

function serializeGameSuggestionBoost(
  row: typeof gameSuggestionBoosts.$inferSelect,
): GameSuggestionBoostRecord {
  return {
    id: row.id,
    suggestionId: row.suggestionId,
    viewerId: row.viewerId,
    amount: row.amount,
    createdAt: row.createdAt.toISOString(),
  };
}

function buildGameSuggestionWithMeta(params: {
  suggestion: GameSuggestionRecord;
  viewer: ViewerRecord | null;
  boosts?: GameSuggestionBoostRecord[];
  boostSettings?: GameSuggestionBoostSettingsRecord;
}): GameSuggestionWithMeta {
  const boosts = params.boosts ?? [];
  const boostSettings = params.boostSettings ?? DEFAULT_GAME_SUGGESTION_BOOST_SETTINGS;
  const appliedBoostModifiers = getAppliedGameSuggestionBoostModifiers(
    params.suggestion,
    params.viewer,
    boostSettings,
  );
  const totalMultiplier = appliedBoostModifiers.reduce((product, entry) => product * entry.multiplier, 1);

  return {
    ...params.suggestion,
    suggestedBy: params.viewer?.youtubeDisplayName ?? "Viewer",
    suggestedByYoutubeHandle: params.viewer?.youtubeHandle ?? null,
    viewerBoostTotal: boosts.reduce((sum, entry) => sum + entry.amount, 0),
    boostedScore: Math.round(params.suggestion.totalVotes * totalMultiplier),
    appliedBoostModifiers,
  };
}

function getAppliedGameSuggestionBoostModifiers(
  suggestion: GameSuggestionRecord,
  viewer: ViewerRecord | null,
  settings: GameSuggestionBoostSettingsRecord,
): GameSuggestionAppliedBoostModifier[] {
  const modifiers: GameSuggestionAppliedBoostModifier[] = [];

  if (suggestion.isOwned) {
    modifiers.push({ key: "owned_game", label: "Já possui", multiplier: settings.ownedGameMultiplier });
  }

  if (suggestion.psPlusAvailable) {
    modifiers.push({
      key: "ps_plus",
      label: "PS Plus",
      multiplier: settings.psPlusMultiplier,
    });
  }

  if (
    typeof suggestion.howLongToBeat?.mainStoryMinutes === "number" &&
    suggestion.howLongToBeat.mainStoryMinutes > 0 &&
    suggestion.howLongToBeat.mainStoryMinutes < 10 * 60
  ) {
    modifiers.push({
      key: "short_game",
      label: "Menos de 10h",
      multiplier: settings.shortGameMultiplier,
    });
  }

  if (viewer?.email && (isDemoMode || adminEmails.has(viewer.email.toLowerCase()))) {
    modifiers.push({
      key: "admin_suggestion",
      label: "Enviada pelo admin",
      multiplier: settings.adminSuggestionMultiplier,
    });
  }

  return modifiers;
}

function sortGameSuggestionWithMeta(left: GameSuggestionWithMeta, right: GameSuggestionWithMeta) {
  if (right.boostedScore !== left.boostedScore) {
    return right.boostedScore - left.boostedScore;
  }

  if (right.totalVotes !== left.totalVotes) {
    return right.totalVotes - left.totalVotes;
  }

  return +new Date(right.createdAt) - +new Date(left.createdAt);
}

function listDemoGameSuggestions(
  viewerId?: string | null,
  boostSettings: GameSuggestionBoostSettingsRecord = DEFAULT_GAME_SUGGESTION_BOOST_SETTINGS,
) {
  const store = getDemoStore();
  const viewerBoosts = viewerId
    ? store.gameSuggestionBoosts.filter((entry) => entry.viewerId === viewerId)
    : [];

  return [...store.gameSuggestions]
    .map((suggestion) =>
      buildGameSuggestionWithMeta({
        suggestion,
        viewer: getDemoViewerById(store, suggestion.viewerId),
        boosts: viewerBoosts.filter((entry) => entry.suggestionId === suggestion.id),
        boostSettings,
      }),
    )
    .sort(sortGameSuggestionWithMeta);
}

function shouldRefreshHowLongToBeat(row: typeof gameSuggestions.$inferSelect, now = Date.now()) {
  const hasCompletionTime = row.hltbMainStoryMinutes || row.hltbMainExtraMinutes || row.hltbCompletionistMinutes;
  if (!row.hltbId && !hasCompletionTime) {
    return !row.hltbFetchedAt || now - row.hltbFetchedAt.getTime() > HOWLONGTOBEAT_MISSING_CACHE_TTL_MS;
  }

  if (!row.hltbFetchedAt) {
    return true;
  }

  return now - row.hltbFetchedAt.getTime() > HOWLONGTOBEAT_CACHE_TTL_MS;
}

function getHowLongToBeatSearchTitle(row: typeof gameSuggestions.$inferSelect) {
  return (row.canonicalName ?? row.name).trim();
}

function getHowLongToBeatPlatformName(platforms: unknown) {
  return Array.isArray(platforms) && typeof platforms[0] === "string"
    ? platforms[0]
    : null;
}

async function refreshStaleHowLongToBeatRows(
  db: NonNullable<ReturnType<typeof getDb>>,
  rows: Array<typeof gameSuggestions.$inferSelect>,
) {
  const staleRows = rows
    .filter((row) => shouldRefreshHowLongToBeat(row))
    .slice(0, HOWLONGTOBEAT_REFRESH_BATCH_LIMIT);

  if (staleRows.length === 0) {
    return rows;
  }

  const refreshedRows = new Map<string, typeof gameSuggestions.$inferSelect>();

  await Promise.all(staleRows.map(async (row) => {
    try {
      const resolution = await resolveHowLongToBeatGame(
        getHowLongToBeatSearchTitle(row),
        getHowLongToBeatPlatformName(row.platforms),
      );
      const howLongToBeatColumns = buildHowLongToBeatColumns(resolution);

      const [updated] = await db
        .update(gameSuggestions)
        .set(howLongToBeatColumns)
        .where(and(eq(gameSuggestions.creatorId, DEFAULT_CREATOR_ID), eq(gameSuggestions.id, row.id)))
        .returning();

      if (updated) {
        refreshedRows.set(updated.id, updated);
      }
    } catch {
      // HLTB is best-effort data; stale cache must not block the recommendations list.
    }
  }));

  return rows.map((row) => refreshedRows.get(row.id) ?? row);
}

function getSteamStoreCountryCode() {
  return env.STEAM_STORE_COUNTRY_CODE ?? STEAM_DEFAULT_COUNTRY_CODE;
}

function getSteamStoreLanguage() {
  return env.STEAM_STORE_LANGUAGE ?? STEAM_DEFAULT_LANGUAGE;
}

function buildSteamPriceColumns(resolution: SteamPriceResolution) {
  const match = resolution.match;
  if (!match) {
    return {
      steamAppId: null,
      steamName: null,
      steamStoreUrl: null,
      steamCurrency: null,
      steamInitialPrice: null,
      steamFinalPrice: null,
      steamDiscountPercent: null,
      steamIsFree: false,
      steamMatchConfidence: null,
      steamCheckedAt: resolution.checkedAt,
      steamLastPriceAt: null,
      updatedAt: resolution.checkedAt,
    };
  }

  const hasPrice = match.isFree || typeof match.finalPriceCents === "number";

  return {
    steamAppId: match.appId,
    steamName: match.name,
    steamStoreUrl: match.storeUrl,
    steamCurrency: match.currency,
    steamInitialPrice: match.initialPriceCents,
    steamFinalPrice: match.finalPriceCents,
    steamDiscountPercent: match.discountPercent,
    steamIsFree: match.isFree,
    steamMatchConfidence: match.matchConfidence,
    steamCheckedAt: resolution.checkedAt,
    steamLastPriceAt: hasPrice ? resolution.checkedAt : null,
    updatedAt: resolution.checkedAt,
  };
}

function getSteamSearchCandidate(row: typeof gameSuggestions.$inferSelect) {
  return {
    name: row.name,
    canonicalName: row.canonicalName,
    linkUrl: row.linkUrl,
    steamAppId: row.steamAppId,
    steamStoreUrl: row.steamStoreUrl,
  };
}

function shouldRefreshSteamPrice(row: typeof gameSuggestions.$inferSelect, now = Date.now()) {
  if (!row.steamCheckedAt) {
    return true;
  }

  return now - row.steamCheckedAt.getTime() > STEAM_PRICE_SYNC_INTERVAL_MS;
}

async function refreshGameSuggestionSteamPrice(suggestionId: string) {
  const db = getDb();
  if (isDemoMode || !db) {
    return null;
  }

  const [suggestion] = await db
    .select()
    .from(gameSuggestions)
    .where(and(eq(gameSuggestions.creatorId, DEFAULT_CREATOR_ID), eq(gameSuggestions.id, suggestionId)))
    .limit(1);
  if (!suggestion) {
    return null;
  }

  const resolution = await resolveSteamGamePrice(getSteamSearchCandidate(suggestion), {
    countryCode: getSteamStoreCountryCode(),
    language: getSteamStoreLanguage(),
  });

  await db
    .update(gameSuggestions)
    .set(buildSteamPriceColumns(resolution))
    .where(and(eq(gameSuggestions.creatorId, DEFAULT_CREATOR_ID), eq(gameSuggestions.id, suggestionId)));

  return (await listGameSuggestions(suggestion.viewerId)).find((entry) => entry.id === suggestionId) ?? null;
}

function buildPsPlusCatalogItemId(region: string, productId: string) {
  return `${region}:${productId}`.slice(0, 160);
}

function serializePsPlusCatalogItem(row: typeof psPlusCatalogItems.$inferSelect): PsPlusCatalogItem {
  const platforms = Array.isArray(row.platforms) ? row.platforms : [];

  return {
    productId: row.productId,
    titleId: row.titleId ?? null,
    name: row.name,
    normalizedName: row.normalizedName,
    productUrl: row.productUrl,
    platforms: platforms.filter((entry): entry is string => typeof entry === "string"),
    region: row.region,
    tier: row.tier,
  };
}

function buildPsPlusAvailabilityUpdate(
  suggestion: typeof gameSuggestions.$inferSelect,
  catalogItems: PsPlusCatalogItem[],
  now: Date,
) {
  const match = findBestPsPlusCatalogMatch(
    {
      name: suggestion.name,
      canonicalName: suggestion.canonicalName,
      platforms: Array.isArray(suggestion.platforms)
        ? suggestion.platforms.filter((entry): entry is string => typeof entry === "string")
        : [],
      psPlusProductId: suggestion.psPlusProductId,
      psPlusTitleId: suggestion.psPlusTitleId,
    },
    catalogItems,
  );

  return {
    psPlusAvailable: Boolean(match),
    psPlusRegion: match?.region ?? suggestion.psPlusRegion,
    psPlusTier: match?.tier ?? suggestion.psPlusTier,
    psPlusProductId: match?.productId ?? suggestion.psPlusProductId,
    psPlusTitleId: match?.titleId ?? suggestion.psPlusTitleId,
    psPlusProductUrl: match?.productUrl ?? suggestion.psPlusProductUrl,
    psPlusCheckedAt: now,
    psPlusLastSeenAt: match ? now : suggestion.psPlusLastSeenAt,
    updatedAt: now,
  };
}

async function getCurrentPsPlusCatalogItems(region = PS_PLUS_DELUXE_REGION) {
  const db = getDb();
  if (isDemoMode || !db) {
    return [];
  }

  const [state] = await db
    .select()
    .from(psPlusCatalogSyncState)
    .where(eq(psPlusCatalogSyncState.region, region))
    .limit(1);
  if (!state?.syncedAt) {
    return [];
  }

  const rows = await db
    .select()
    .from(psPlusCatalogItems)
    .where(
      and(
        eq(psPlusCatalogItems.region, region),
        gte(psPlusCatalogItems.lastSeenAt, state.syncedAt),
      ),
    );

  return rows.map(serializePsPlusCatalogItem);
}

async function ensureFreshPsPlusCatalog({
  force = false,
  now = new Date(),
}: {
  force?: boolean;
  now?: Date;
} = {}) {
  const db = getDb();
  if (isDemoMode || !db) {
    return {
      mode: "demo" as const,
      skipped: true,
      reason: "demo_mode",
      itemCount: 0,
      updatedSuggestionCount: 0,
    };
  }

  const [state] = await db
    .select()
    .from(psPlusCatalogSyncState)
    .where(eq(psPlusCatalogSyncState.region, PS_PLUS_DELUXE_REGION))
    .limit(1);
  if (!force && state?.nextSyncAt && state.nextSyncAt > now) {
    return {
      mode: "database" as const,
      skipped: true,
      reason: "fresh_catalog",
      itemCount: state.itemCount,
      updatedSuggestionCount: 0,
      nextSyncAt: state.nextSyncAt.toISOString(),
    };
  }

  const startedAt = now;
  try {
    const catalog = await fetchPsPlusDeluxeCatalog({ region: PS_PLUS_DELUXE_REGION });
    if (catalog.itemCount === 0) {
      throw new Error("playstation_store_empty_catalog");
    }

    await db.transaction(async (tx) => {
      for (const item of catalog.items) {
        await tx
          .insert(psPlusCatalogItems)
          .values({
            id: buildPsPlusCatalogItemId(item.region, item.productId),
            region: item.region,
            tier: item.tier,
            productId: item.productId,
            titleId: item.titleId,
            name: item.name,
            normalizedName: item.normalizedName || normalizePsPlusGameName(item.name),
            productUrl: item.productUrl,
            platforms: item.platforms,
            firstSeenAt: startedAt,
            lastSeenAt: startedAt,
            updatedAt: startedAt,
          })
          .onConflictDoUpdate({
            target: psPlusCatalogItems.id,
            set: {
              tier: item.tier,
              titleId: item.titleId,
              name: item.name,
              normalizedName: item.normalizedName || normalizePsPlusGameName(item.name),
              productUrl: item.productUrl,
              platforms: item.platforms,
              lastSeenAt: startedAt,
              updatedAt: startedAt,
            },
          });
      }

      await tx
        .insert(psPlusCatalogSyncState)
        .values({
          region: catalog.region,
          tier: catalog.tier,
          status: "ok",
          itemCount: catalog.itemCount,
          syncedAt: startedAt,
          nextSyncAt: new Date(startedAt.getTime() + PS_PLUS_SYNC_INTERVAL_MS),
          lastError: null,
          updatedAt: startedAt,
        })
        .onConflictDoUpdate({
          target: psPlusCatalogSyncState.region,
          set: {
            tier: catalog.tier,
            status: "ok",
            itemCount: catalog.itemCount,
            syncedAt: startedAt,
            nextSyncAt: new Date(startedAt.getTime() + PS_PLUS_SYNC_INTERVAL_MS),
            lastError: null,
            updatedAt: startedAt,
          },
        });
    });

    // PS Plus enrichment belongs to Ludylops' legacy flow; community games are never synced here.
    const suggestionRows = await db.select().from(gameSuggestions).where(eq(gameSuggestions.creatorId, DEFAULT_CREATOR_ID));
    let updatedSuggestionCount = 0;
    for (const suggestion of suggestionRows) {
      const update = buildPsPlusAvailabilityUpdate(suggestion, catalog.items, startedAt);
      await db
        .update(gameSuggestions)
        .set(update)
        .where(and(eq(gameSuggestions.creatorId, DEFAULT_CREATOR_ID), eq(gameSuggestions.id, suggestion.id)));
      updatedSuggestionCount += 1;
    }

    return {
      mode: "database" as const,
      skipped: false,
      itemCount: catalog.itemCount,
      updatedSuggestionCount,
      nextSyncAt: new Date(startedAt.getTime() + PS_PLUS_SYNC_INTERVAL_MS).toISOString(),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown_playstation_store_error";
    await db
      .insert(psPlusCatalogSyncState)
      .values({
        region: PS_PLUS_DELUXE_REGION,
        tier: PS_PLUS_DELUXE_TIER,
        status: "error",
        itemCount: state?.itemCount ?? 0,
        syncedAt: state?.syncedAt ?? null,
        nextSyncAt: new Date(startedAt.getTime() + 60 * 60 * 1000),
        lastError: message,
        updatedAt: startedAt,
      })
      .onConflictDoUpdate({
        target: psPlusCatalogSyncState.region,
        set: {
          tier: PS_PLUS_DELUXE_TIER,
          status: "error",
          nextSyncAt: new Date(startedAt.getTime() + 60 * 60 * 1000),
          lastError: message,
          updatedAt: startedAt,
        },
      });

    throw error;
  }
}

async function refreshGameSuggestionPsPlusAvailability(suggestionId: string) {
  const db = getDb();
  if (isDemoMode || !db) {
    return null;
  }

  try {
    await ensureFreshPsPlusCatalog();
  } catch (error) {
    console.warn("[ps-plus] Failed to refresh catalog before checking suggestion.", {
      suggestionId,
      error,
    });
  }

  const [suggestion] = await db
    .select()
    .from(gameSuggestions)
    .where(and(eq(gameSuggestions.creatorId, DEFAULT_CREATOR_ID), eq(gameSuggestions.id, suggestionId)))
    .limit(1);
  if (!suggestion) {
    return null;
  }

  const catalog = await getCurrentPsPlusCatalogItems();
  if (catalog.length === 0) {
    return null;
  }

  const now = new Date();
  await db
    .update(gameSuggestions)
    .set(buildPsPlusAvailabilityUpdate(suggestion, catalog, now))
    .where(and(eq(gameSuggestions.creatorId, DEFAULT_CREATOR_ID), eq(gameSuggestions.id, suggestionId)));

  return (await listGameSuggestions(suggestion.viewerId)).find((entry) => entry.id === suggestionId) ?? null;
}

export async function syncPsPlusDeluxeCatalog({ force = false }: { force?: boolean } = {}) {
  return ensureFreshPsPlusCatalog({ force });
}

export async function syncSteamGameSuggestionPrices({
  force = false,
  limit = STEAM_PRICE_REFRESH_BATCH_LIMIT,
}: {
  force?: boolean;
  limit?: number;
} = {}) {
  const db = getDb();
  if (isDemoMode || !db) {
    return {
      mode: "demo" as const,
      skipped: true,
      reason: "demo_mode",
      inspectedCount: 0,
      updatedCount: 0,
      unresolvedCount: 0,
      failedCount: 0,
    };
  }

  const rows = await db
    .select()
    .from(gameSuggestions)
    .where(and(eq(gameSuggestions.creatorId, DEFAULT_CREATOR_ID), inArray(gameSuggestions.status, ["open", "accepted", "played"])));
  const now = Date.now();
  const batchLimit = Number.isInteger(limit) && limit > 0 ? limit : STEAM_PRICE_REFRESH_BATCH_LIMIT;
  const staleRows = rows
    .filter((row) => force || shouldRefreshSteamPrice(row, now))
    .sort((left, right) => {
      const leftCheckedAt = left.steamCheckedAt?.getTime() ?? 0;
      const rightCheckedAt = right.steamCheckedAt?.getTime() ?? 0;
      return leftCheckedAt - rightCheckedAt;
    })
    .slice(0, batchLimit);

  let updatedCount = 0;
  let unresolvedCount = 0;
  let failedCount = 0;

  for (const row of staleRows) {
    try {
      const resolution = await resolveSteamGamePrice(getSteamSearchCandidate(row), {
        countryCode: getSteamStoreCountryCode(),
        language: getSteamStoreLanguage(),
      });

      await db
        .update(gameSuggestions)
        .set(buildSteamPriceColumns(resolution))
        .where(and(eq(gameSuggestions.creatorId, DEFAULT_CREATOR_ID), eq(gameSuggestions.id, row.id)));

      if (resolution.match) {
        updatedCount += 1;
      } else {
        unresolvedCount += 1;
      }
    } catch (error) {
      failedCount += 1;
      console.warn("[steam] Failed to refresh game suggestion price.", {
        suggestionId: row.id,
        error,
      });
    }
  }

  return {
    mode: "database" as const,
    skipped: staleRows.length === 0,
    inspectedCount: staleRows.length,
    updatedCount,
    unresolvedCount,
    failedCount,
  };
}

function isMissingGameSuggestionSchemaError(error: unknown) {
  const tableNames = [
    '"game_suggestions"',
    '"game_suggestion_boosts"',
    "game_suggestions",
    "game_suggestion_boosts",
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

export async function listGameSuggestions(
  viewerId?: string | null,
  { refreshHltb = false }: { refreshHltb?: boolean } = {},
) {
  const db = getDb();

  if (isDemoMode || !db) {
    return listDemoGameSuggestions(viewerId, await getGameSuggestionBoostSettings());
  }

  let suggestionRows: Array<typeof gameSuggestions.$inferSelect>;
  let boostRows: Array<typeof gameSuggestionBoosts.$inferSelect>;
  let boostSettings: GameSuggestionBoostSettingsRecord;

  try {
    [suggestionRows, boostRows, boostSettings] = await Promise.all([
      // Community games live in the same tables; the legacy flow only ever sees Ludylops'.
      db.select().from(gameSuggestions).where(eq(gameSuggestions.creatorId, DEFAULT_CREATOR_ID))
        .orderBy(desc(gameSuggestions.totalVotes), desc(gameSuggestions.createdAt)),
      viewerId
        ? db.select().from(gameSuggestionBoosts).where(and(eq(gameSuggestionBoosts.creatorId, DEFAULT_CREATOR_ID), eq(gameSuggestionBoosts.viewerId, viewerId)))
        : Promise.resolve([]),
      getGameSuggestionBoostSettings(),
    ]);
  } catch (error) {
    if (isMissingGameSuggestionSchemaError(error)) {
      return listDemoGameSuggestions(viewerId, await getGameSuggestionBoostSettings());
    }
    throw error;
  }

  if (refreshHltb) {
    suggestionRows = await refreshStaleHowLongToBeatRows(db, suggestionRows);
  }

  const serializedSuggestions = suggestionRows.map(serializeGameSuggestion);
  const viewerIds = [...new Set(serializedSuggestions.map((entry) => entry.viewerId))];
  const suggestionViewers = viewerIds.length
    ? await db.select().from(users).where(inArray(users.id, viewerIds))
    : [];
  const viewerMap = new Map(suggestionViewers.map((row) => [row.id, serializeViewer(row)]));
  const serializedBoosts = boostRows.map(serializeGameSuggestionBoost);
  const boostsBySuggestion = new Map<string, GameSuggestionBoostRecord[]>();
  for (const boost of serializedBoosts) {
    const entries = boostsBySuggestion.get(boost.suggestionId);
    if (entries) entries.push(boost);
    else boostsBySuggestion.set(boost.suggestionId, [boost]);
  }

  return serializedSuggestions
    .map((suggestion) =>
      buildGameSuggestionWithMeta({
        suggestion,
        viewer: viewerMap.get(suggestion.viewerId) ?? null,
        boosts: boostsBySuggestion.get(suggestion.id) ?? [],
        boostSettings,
      }),
    )
    .sort(sortGameSuggestionWithMeta);
}

export async function listAdminGameSuggestions() {
  return listGameSuggestions(undefined, { refreshHltb: true });
}

export async function createGameSuggestion(input: {
  viewerId: string;
  name: string;
  description?: string | null;
  linkUrl?: string | null;
  igdbId?: number | null;
  canonicalName?: string | null;
  coverImageUrl?: string | null;
  releaseYear?: number | null;
  platforms?: string[] | null;
  genres?: string[] | null;
  source?: string;
}) {
  const viewer = await withViewerById(input.viewerId);
  if (!viewer) {
    throw new Error("Viewer não encontrado.");
  }

  const name = input.name.trim();
  const canonicalName = input.canonicalName?.trim() || null;
  const displayName = canonicalName ?? name;
  const slug = slugify(displayName);
  const description = input.description?.trim() || null;
  const linkUrl = input.linkUrl?.trim() || null;
  const coverImageUrl = input.coverImageUrl?.trim() || null;
  const platforms = (input.platforms ?? []).map((entry) => entry.trim()).filter(Boolean).slice(0, 4);
  const genres = (input.genres ?? []).map((entry) => entry.trim()).filter(Boolean).slice(0, 3);
  if (!slug) {
    throw new Error("invalid_name");
  }

  const source = input.source ?? "web";
  const suggestionId = randomUUID();
  const creationCost = (await getPipetzPricing()).gameSuggestionCost;
  const db = getDb();
  if (isDemoMode || !db) {
    const store = getDemoStore();
    const duplicate = store.gameSuggestions.find(
      (entry) =>
        (entry.slug === slug || (input.igdbId && entry.igdbId === input.igdbId)) &&
        (entry.status === "open" || entry.status === "accepted"),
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

    const suggestion: GameSuggestionRecord = {
      id: suggestionId,
      viewerId: input.viewerId,
      slug,
      name: displayName,
      description,
      linkUrl,
      igdbId: input.igdbId ?? null,
      canonicalName,
      coverImageUrl,
      releaseYear: input.releaseYear ?? null,
      platforms,
      genres,
      howLongToBeat: null,
      isOwned: false,
      psPlusAvailable: false,
      psPlusRegion: null,
      psPlusTier: null,
      psPlusProductId: null,
      psPlusTitleId: null,
      psPlusProductUrl: null,
      psPlusCheckedAt: null,
      psPlusLastSeenAt: null,
      steamStore: null,
      status: "open",
      totalVotes: 0,
      createdAt,
      updatedAt: createdAt,
    };
    store.gameSuggestions.unshift(suggestion);

    createLedgerEntry(store, {
      viewerId: input.viewerId,
      kind: "game_suggestion_creation",
      amount: -creationCost,
      source,
      externalEventId: null,
      metadata: { suggestionId, slug, cost: creationCost },
      createdAt,
    });

    return buildGameSuggestionWithMeta({
      suggestion,
      viewer,
      boosts: [],
      boostSettings: await getGameSuggestionBoostSettings(),
    });
  }

  const createdAt = new Date();
  const howLongToBeat = await resolveHowLongToBeatGame(displayName, platforms[0] ?? null);
  await db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(gameSuggestions)
      .where(
        and(
          eq(gameSuggestions.creatorId, DEFAULT_CREATOR_ID),
          input.igdbId
            ? sql`(${gameSuggestions.slug} = ${slug} or ${gameSuggestions.igdbId} = ${input.igdbId})`
            : eq(gameSuggestions.slug, slug),
          inArray(gameSuggestions.status, ["open", "accepted"]),
        ),
      )
      .limit(1);
    if (existing) {
      throw new Error("suggestion_already_exists");
    }

    await spendPipetz(tx, {
      viewerId: input.viewerId,
      kind: "game_suggestion_creation",
      amount: creationCost,
      source,
      metadata: { suggestionId, slug, cost: creationCost },
      createdAt,
    });

    await tx.insert(gameSuggestions).values({
      id: suggestionId,
      creatorId: DEFAULT_CREATOR_ID,
      viewerId: input.viewerId,
      slug,
      name: displayName,
      description,
      linkUrl,
      igdbId: input.igdbId ?? null,
      canonicalName,
      coverImageUrl,
      releaseYear: input.releaseYear ?? null,
      platforms,
      genres,
      ...buildHowLongToBeatColumns(howLongToBeat),
      isOwned: false,
      psPlusAvailable: false,
      status: "open",
      totalVotes: 0,
      createdAt,
      updatedAt: createdAt,
    });
  });

  const created = (await listGameSuggestions(input.viewerId)).find((entry) => entry.id === suggestionId);
  if (!created) {
    throw new Error("Falha ao criar sugestão.");
  }

  let result = created;

  try {
    result = (await refreshGameSuggestionPsPlusAvailability(suggestionId)) ?? result;
  } catch (error) {
    console.warn("[ps-plus] Failed to check new game suggestion availability.", {
      suggestionId,
      error,
    });
  }

  try {
    result = (await refreshGameSuggestionSteamPrice(suggestionId)) ?? result;
  } catch (error) {
    console.warn("[steam] Failed to check new game suggestion price.", {
      suggestionId,
      error,
    });
  }

  return result;
}

export async function boostGameSuggestion(input: {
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
    const suggestion = store.gameSuggestions.find((entry) => entry.id === input.suggestionId);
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

    const boost: GameSuggestionBoostRecord = {
      id: randomUUID(),
      suggestionId: suggestion.id,
      viewerId: input.viewerId,
      amount: input.amount,
      createdAt: now,
    };
    store.gameSuggestionBoosts.unshift(boost);

    createLedgerEntry(store, {
      viewerId: input.viewerId,
      kind: "game_suggestion_boost",
      amount: -input.amount,
      source: input.source,
      externalEventId: null,
      metadata: { suggestionId: suggestion.id },
      createdAt: now,
    });

    return buildGameSuggestionWithMeta({
      suggestion,
      viewer: getDemoViewerById(store, suggestion.viewerId),
      boosts: store.gameSuggestionBoosts.filter(
        (entry) => entry.viewerId === input.viewerId && entry.suggestionId === suggestion.id,
      ),
      boostSettings: await getGameSuggestionBoostSettings(),
    });
  }

  await db.transaction(async (tx) => {
    const [suggestion] = await tx
      .select()
      .from(gameSuggestions)
      .where(and(eq(gameSuggestions.creatorId, DEFAULT_CREATOR_ID), eq(gameSuggestions.id, input.suggestionId)))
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
      kind: "game_suggestion_boost",
      amount: input.amount,
      source: input.source,
      metadata: { suggestionId: input.suggestionId },
      createdAt: now,
    });

    await tx.insert(gameSuggestionBoosts).values({
      id: randomUUID(),
      creatorId: DEFAULT_CREATOR_ID,
      suggestionId: input.suggestionId,
      viewerId: input.viewerId,
      amount: input.amount,
      createdAt: now,
    });

    await tx
      .update(gameSuggestions)
      .set({
        totalVotes: sql`${gameSuggestions.totalVotes} + ${input.amount}`,
        updatedAt: now,
      })
      .where(and(eq(gameSuggestions.creatorId, DEFAULT_CREATOR_ID), eq(gameSuggestions.id, input.suggestionId)));
  });

  const updated = (await listGameSuggestions(input.viewerId)).find((entry) => entry.id === input.suggestionId);
  if (!updated) {
    throw new Error("suggestion_not_found");
  }
  return updated;
}

export async function updateGameSuggestionStatus(input: {
  suggestionId: string;
  status?: GameSuggestionRecord["status"];
  isOwned?: boolean;
}) {
  const db = getDb();

  if (isDemoMode || !db) {
    const store = getDemoStore();
    const suggestion = store.gameSuggestions.find((entry) => entry.id === input.suggestionId);
    if (!suggestion) {
      throw new Error("suggestion_not_found");
    }
    if (input.status !== undefined) suggestion.status = input.status;
    if (input.isOwned !== undefined) suggestion.isOwned = input.isOwned;
    suggestion.updatedAt = new Date().toISOString();
    return buildGameSuggestionWithMeta({
      suggestion,
      viewer: getDemoViewerById(store, suggestion.viewerId),
      boostSettings: await getGameSuggestionBoostSettings(),
    });
  }

  const updatedAt = new Date();
  const [updated] = await db
    .update(gameSuggestions)
    .set({
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.isOwned !== undefined ? { isOwned: input.isOwned } : {}),
      updatedAt,
    })
    .where(and(eq(gameSuggestions.creatorId, DEFAULT_CREATOR_ID), eq(gameSuggestions.id, input.suggestionId)))
    .returning();
  if (!updated) {
    throw new Error("suggestion_not_found");
  }

  const result = (await listAdminGameSuggestions()).find((entry) => entry.id === input.suggestionId);
  if (!result) {
    throw new Error("suggestion_not_found");
  }
  return result;
}

export async function updateGameSuggestionCatalog(input: {
  suggestionId: string;
  igdbId: number;
  canonicalName: string;
  coverImageUrl?: string | null;
  releaseYear?: number | null;
  platforms?: string[] | null;
  genres?: string[] | null;
}) {
  const canonicalName = input.canonicalName.trim();
  const slug = slugify(canonicalName);
  const coverImageUrl = input.coverImageUrl?.trim() || null;
  const platforms = (input.platforms ?? []).map((entry) => entry.trim()).filter(Boolean).slice(0, 4);
  const genres = (input.genres ?? []).map((entry) => entry.trim()).filter(Boolean).slice(0, 3);

  if (!slug) {
    throw new Error("invalid_name");
  }

  const db = getDb();
  if (isDemoMode || !db) {
    const store = getDemoStore();
    const suggestion = store.gameSuggestions.find((entry) => entry.id === input.suggestionId);
    if (!suggestion) {
      throw new Error("suggestion_not_found");
    }

    suggestion.slug = slug;
    suggestion.name = canonicalName;
    suggestion.igdbId = input.igdbId;
    suggestion.canonicalName = canonicalName;
    suggestion.coverImageUrl = coverImageUrl;
    suggestion.releaseYear = input.releaseYear ?? null;
    suggestion.platforms = platforms;
    suggestion.genres = genres;
    suggestion.howLongToBeat = null;
    suggestion.steamStore = null;
    suggestion.updatedAt = new Date().toISOString();

    const viewer = store.viewers.find((entry) => entry.id === suggestion.viewerId) ?? null;
    return buildGameSuggestionWithMeta({
      suggestion,
      viewer,
      boostSettings: await getGameSuggestionBoostSettings(),
    });
  }

  const howLongToBeat = await resolveHowLongToBeatGame(canonicalName, platforms[0] ?? null);
  const [updated] = await db
    .update(gameSuggestions)
    .set({
      slug,
      name: canonicalName,
      igdbId: input.igdbId,
      canonicalName,
      coverImageUrl,
      releaseYear: input.releaseYear ?? null,
      platforms,
      genres,
      ...buildHowLongToBeatColumns(howLongToBeat),
      updatedAt: new Date(),
    })
    .where(and(eq(gameSuggestions.creatorId, DEFAULT_CREATOR_ID), eq(gameSuggestions.id, input.suggestionId)))
    .returning();

  if (!updated) {
    throw new Error("suggestion_not_found");
  }

  const result = (await listAdminGameSuggestions()).find((entry) => entry.id === input.suggestionId);
  if (!result) {
    throw new Error("suggestion_not_found");
  }

  let refreshedResult = result;

  try {
    refreshedResult = (await refreshGameSuggestionPsPlusAvailability(input.suggestionId)) ?? refreshedResult;
  } catch (error) {
    console.warn("[ps-plus] Failed to check updated game suggestion availability.", {
      suggestionId: input.suggestionId,
      error,
    });
  }

  try {
    refreshedResult = (await refreshGameSuggestionSteamPrice(input.suggestionId)) ?? refreshedResult;
  } catch (error) {
    console.warn("[steam] Failed to check updated game suggestion price.", {
      suggestionId: input.suggestionId,
      error,
    });
  }

  return refreshedResult;
}
