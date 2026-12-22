import { DEFAULT_CREATOR_ID } from "@/lib/creators/defaults";
import { consolidateAccountEconomies, lockEconomyIdentity, mergeCreatorEconomies } from "@/lib/creators/economy-identity";
import { mergeCommunityIdentity, mergeDemoCommunityIdentity } from "@/lib/creators/community-identity.server";
import { buildHowLongToBeatColumns } from "@/lib/howlongtobeat-columns";
import { consolidateDemoAccountEconomies, economyDemoStore, mergeDemoEconomies } from "@/lib/creators/economy-demo";
import { type CreatorContext, requireCreatorContext, requireDefaultCreatorCapability } from "@/lib/creators/context";

import { randomUUID } from "node:crypto";

import { and, desc, eq, gt, gte, inArray, lt, sql } from "drizzle-orm";

import {
  calculateHouseBetEntries,
  calculateBetPayouts,
  evaluateBetLifecycleAction,
  evaluateBetPlacement,
  shouldRefundBetOnResolve,
} from "@/lib/bets/service";
import { getDb } from "@/lib/db/client";
import {
  betEntries,
  betOptions,
  bets,
  bridgeClients,
  catalogItems,
  creatorBalances,
  creatorLedger,
  economyViewerRedirects,
  creatorSuggestionBoosts,
  creatorSuggestions,
  gameSuggestionBoosts,
  gameSuggestions,
  googleAccounts,
  googleAccountViewers,
  googleRiscDeliveries,
  liveLikeGoalRewards,
  liveLikeGoals,
  obsOverlayControl,
  pointLedger,
  psPlusCatalogItems,
  psPlusCatalogSyncState,
  quoteOverlayQueue,
  quoteOverlayState,
  quotes,
  productRecommendations,
  redemptions,
  streamerbotCounters,
  streamerbotEventLog,
  users,
  videoSuggestionBoosts,
  videoSuggestions,
  viewerBalances,
  viewerLinks,
} from "@/lib/db/schema";
import {
  demoBalances,
  demoBetEntries,
  demoBetOptions,
  demoBetRecords,
  demoBridgeClients,
  demoCatalog,
  demoCreatorSuggestionBoosts,
  demoCreatorSuggestions,
  demoGameSuggestionBoosts,
  demoGameSuggestions,
  demoGoogleAccounts,
  demoGoogleAccountViewers,
  demoGoogleRiscDeliveries,
  demoLedger,
  demoQuotes,
  demoProductRecommendations,
  demoRedemptions,
  demoVideoSuggestionBoosts,
  demoVideoSuggestions,
  demoViewers,
} from "@/lib/demo-data";
import { adminEmails, env, isDemoMode } from "@/lib/env";
import { CREATOR_SUGGESTION_CREATION_COST } from "@/lib/creator-suggestions/constants";
import { GAME_SUGGESTION_CREATION_COST } from "@/lib/game-suggestions/constants";
import { VIDEO_SUGGESTION_CREATION_COST } from "@/lib/video-suggestions/constants";
import { normalizeVideoSuggestionStatus } from "@/lib/video-suggestions/admin-actions";
import {
  eventRequiresActiveLivestream,
  requireActiveLivestream,
} from "@/lib/streamerbot/live-status";
import { getCurrentGame } from "@/lib/current-game";
import { normalizeYoutubeHandle } from "@/lib/youtube/identity";
import { getObsOverlayStyleConfig } from "@/lib/obs-overlay-settings";
import { evaluateRedeemability } from "@/lib/redemptions/service";
import { resolveHowLongToBeatGame } from "@/lib/howlongtobeat";
import {
  fetchPsPlusDeluxeCatalog,
  findBestPsPlusCatalogMatch,
  normalizePsPlusGameName,
  PS_PLUS_DELUXE_REGION,
  PS_PLUS_DELUXE_TIER,
  type PsPlusCatalogItem,
} from "@/lib/playstation/ps-plus";
import {
  resolveSteamGamePrice,
  STEAM_DEFAULT_COUNTRY_CODE,
  STEAM_DEFAULT_LANGUAGE,
  type SteamPriceResolution,
} from "@/lib/steam/store";
import {
  AdminViewerChannelAttachResult,
  AdminViewerDirectoryRecord,
  AdminViewerLinkResult,
  BetEntryRecord,
  BetOptionMode,
  BetOptionRecord,
  BetRecord,
  BetWithOptionsRecord,
  BetViewerPositionRecord,
  BridgeClientRecord,
  CatalogItemRecord,
  CreatorSuggestionBoostRecord,
  CreatorSuggestionRecord,
  CreatorSuggestionWithMeta,
  GameSuggestionAppliedBoostModifier,
  GameSuggestionBoostRecord,
  GameSuggestionBoostSettingsRecord,
  GameSteamStoreRecord,
  GameSuggestionRecord,
  GameSuggestionWithMeta,
  GoogleAccountRecord,
  GoogleAccountViewerRecord,
  GoogleRiscDeliveryRecord,
  LedgerEntryRecord,
  LiveLikeGoalAdminRecord,
  LiveLikeGoalRecord,
  LiveLikeGoalOverlayStateRecord,
  LiveLikeGoalRewardRecord,
  ObsOverlayAdminStatusRecord,
  ObsOverlayControlRecord,
  PipetzSpendingHistoryRecord,
  PipetzPricingRecord,
  QuoteOverlayStateRecord,
  QuoteOverlayQueueRecord,
  QuoteRecord,
  ProductRecommendationRecord,
  RedemptionRecord,
  SubscriberAlertRecord,
  StreamerbotEventType,
  StreamerbotCounterRecord,
  StreamerbotCounterSummaryRecord,
  VideoSuggestionBoostRecord,
  VideoSuggestionRecord,
  VideoSuggestionWithMeta,
  ViewerChannelOptionRecord,
  ViewerBalanceRecord,
  ViewerLinkRecord,
  ViewerRecord,
} from "@/lib/types";
import { shortCode, slugify } from "@/lib/utils";

function buildSyntheticYoutubeChannelId(input: { googleUserId: string | null; email: string }) {
  const base = input.googleUserId ?? input.email.toLowerCase();
  return `session:${base}`.slice(0, 128);
}

function shouldExcludeFromRanking(email: string | null) {
  return !email || adminEmails.has(email.toLowerCase());
}

const DEFAULT_DEATH_COUNTER_KEY = "death_count";
const DAILY_DEATH_COUNTER_KEY = "death_count_daily";
const HOWLONGTOBEAT_CACHE_TTL_MS = 1000 * 60 * 60 * 24 * 30;
const HOWLONGTOBEAT_MISSING_CACHE_TTL_MS = 1000 * 60 * 15;
const HOWLONGTOBEAT_REFRESH_BATCH_LIMIT = 8;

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
const DEFAULT_DEATH_COUNTER_LABEL = "mortes";
const DAILY_DEATH_COUNTER_LABEL = "mortes do dia";
const DAILY_DEATH_COUNTER_TIME_ZONE = "America/Sao_Paulo";
const GLOBAL_COUNTER_SCOPE_TYPE = "global";
const GLOBAL_COUNTER_SCOPE_KEY = "global";
const STREAMERBOT_COUNTER_STORAGE_SEPARATOR = "::";
const QUOTE_OVERLAY_SLOT = "obs_main";
const QUOTE_OVERLAY_COST = 50;
const QUOTE_OVERLAY_DURATION_SECONDS = 12;
const QUOTE_OVERLAY_LOCK_KEY = 42_001;
const OBS_OVERLAY_CONTROL_KEY = "quotes";
const QUOTE_OVERLAY_QUEUE_LIMIT = 20;
const QUOTE_OVERLAY_QUEUE_TTL_MS = 2 * 60 * 60 * 1000;
const PIPETZ_PRICING_SETTING_SCOPE_TYPE = "setting";
const PIPETZ_PRICING_SETTING_SCOPE_KEY = "pipetz_pricing";
const PIPETZ_PRICING_SETTING_KEYS = {
  gameSuggestionCost: "pricing_game_suggestion",
  videoSuggestionCost: "pricing_video_suggestion",
  quoteOverlayCost: "pricing_quote_overlay",
} as const;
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

const DEFAULT_PIPETZ_PRICING: PipetzPricingRecord = {
  gameSuggestionCost: GAME_SUGGESTION_CREATION_COST,
  videoSuggestionCost: VIDEO_SUGGESTION_CREATION_COST,
  quoteOverlayCost: QUOTE_OVERLAY_COST,
  updatedAt: null,
  updatedBy: null,
};
const DEFAULT_GAME_SUGGESTION_BOOST_SETTINGS: GameSuggestionBoostSettingsRecord = {
  ownedGameMultiplier: 1,
  psPlusMultiplier: 1,
  shortGameMultiplier: 1,
  adminSuggestionMultiplier: 1,
  updatedAt: null,
  updatedBy: null,
};
const CHANNEL_SUBSCRIPTION_REWARD_AMOUNT = 2000;
const LIKE_GOAL_PRESENCE_CRITERION = "presence_tick desde o início da live";

type StreamerbotCounterCommandAction = "increment" | "decrement" | "get" | "reset";
type StreamerbotCounterScopeType = "global" | "game";

type NormalizedStreamerbotCounterScope = {
  scopeType: StreamerbotCounterScopeType;
  scopeKey: string;
  scopeLabel: string | null;
};

function humanizeCounterToken(value: string) {
  return value.replace(/[_-]+/g, " ").trim();
}

function normalizeStreamerbotCounterScope(input: {
  scopeType?: StreamerbotCounterScopeType | null;
  scopeKey?: string | null;
  scopeLabel?: string | null;
  metadata?: Record<string, unknown>;
}): NormalizedStreamerbotCounterScope {
  const metadataScopeType = input.metadata?.scopeType;
  const scopeType =
    input.scopeType ??
    (metadataScopeType === "game" ? "game" : GLOBAL_COUNTER_SCOPE_TYPE);

  if (scopeType === GLOBAL_COUNTER_SCOPE_TYPE) {
    return {
      scopeType,
      scopeKey: GLOBAL_COUNTER_SCOPE_KEY,
      scopeLabel: null,
    };
  }

  const rawScopeKey =
    input.scopeKey?.trim() ||
    (typeof input.metadata?.scopeKey === "string" ? input.metadata.scopeKey.trim() : "");
  const scopeKey = rawScopeKey.toLowerCase();

  if (!scopeKey) {
    throw new Error("scope_key_required");
  }

  const providedScopeLabel = input.scopeLabel?.trim();
  const metadataScopeLabel =
    typeof input.metadata?.scopeLabel === "string" && input.metadata.scopeLabel.trim()
      ? input.metadata.scopeLabel.trim()
      : null;

  return {
    scopeType,
    scopeKey,
    scopeLabel: providedScopeLabel ?? metadataScopeLabel ?? humanizeCounterToken(scopeKey),
  };
}

function buildDefaultStreamerbotCounter(
  counterKey: string,
  scope: NormalizedStreamerbotCounterScope,
  now = new Date(),
): StreamerbotCounterRecord {
  return {
    key: counterKey,
    scopeType: scope.scopeType,
    scopeKey: scope.scopeKey,
    value: 0,
    lastResetAt: null,
    updatedAt: now.toISOString(),
    metadata: {},
  };
}

function buildStreamerbotCounterStorageKey(
  counterKey: string,
  scope: NormalizedStreamerbotCounterScope,
) {
  if (scope.scopeType === GLOBAL_COUNTER_SCOPE_TYPE) {
    return counterKey;
  }

  return `${scope.scopeType}${STREAMERBOT_COUNTER_STORAGE_SEPARATOR}${scope.scopeKey}${STREAMERBOT_COUNTER_STORAGE_SEPARATOR}${counterKey}`;
}

function parseStreamerbotCounterStorageKey(storageKey: string) {
  const parts = storageKey.split(STREAMERBOT_COUNTER_STORAGE_SEPARATOR);
  if (parts.length !== 3) {
    return null;
  }

  const [scopeType, scopeKey, counterKey] = parts;
  if (scopeType !== "game" || !scopeKey || !counterKey) {
    return null;
  }

  return {
    counterKey,
    scopeType,
    scopeKey,
  } satisfies {
    counterKey: string;
    scopeType: StreamerbotCounterScopeType;
    scopeKey: string;
  };
}

function normalizeStreamerbotCounterLabel(input: {
  counterKey: string;
  counterLabel?: string | null;
  metadata?: Record<string, unknown>;
}) {
  const providedLabel = input.counterLabel?.trim();
  if (providedLabel) {
    return providedLabel;
  }

  const metadataLabel = input.metadata?.counterLabel;
  if (typeof metadataLabel === "string" && metadataLabel.trim()) {
    return metadataLabel.trim();
  }

  return humanizeCounterToken(input.counterKey);
}

type DemoStore = {
  viewers: ViewerRecord[];
  googleAccounts: GoogleAccountRecord[];
  googleAccountViewers: GoogleAccountViewerRecord[];
  viewerLinks: ViewerLinkRecord[];
  googleRiscDeliveries: GoogleRiscDeliveryRecord[];
  balances: ViewerBalanceRecord[];
  catalog: CatalogItemRecord[];
  ledger: LedgerEntryRecord[];
  creatorQuotes?: Record<string, QuoteDemoStore>;
  quotes: QuoteRecord[];
  quoteOverlayState: QuoteOverlayStateRecord | null;
  obsOverlayControl: ObsOverlayControlRecord | null;
  quoteOverlayQueue: QuoteOverlayQueueRecord[];
  redemptions: RedemptionRecord[];
  bets: BetRecord[];
  betOptions: BetOptionRecord[];
  betEntries: BetEntryRecord[];
  liveLikeGoals: LiveLikeGoalRecord[];
  liveLikeGoalRewards: LiveLikeGoalRewardRecord[];
  gameSuggestions: GameSuggestionRecord[];
  gameSuggestionBoosts: GameSuggestionBoostRecord[];
  creatorSuggestions: CreatorSuggestionRecord[];
  creatorSuggestionBoosts: CreatorSuggestionBoostRecord[];
  videoSuggestions: VideoSuggestionRecord[];
  videoSuggestionBoosts: VideoSuggestionBoostRecord[];
  productRecommendations: ProductRecommendationRecord[];
  bridgeClients: BridgeClientRecord[];
  streamerbotCounters: StreamerbotCounterRecord[];
  streamerbotEvents: DemoStreamerbotEventLogRecord[];
};

type QuoteDemoStore = Pick<DemoStore, "quotes" | "quoteOverlayState" | "obsOverlayControl" | "quoteOverlayQueue">;

export function getQuoteDemoStore(context: CreatorContext): QuoteDemoStore {
  const creatorId = requireCreatorContext(context);
  const store = getDemoStore();
  if (creatorId === DEFAULT_CREATOR_ID) return store;
  store.creatorQuotes ??= Object.create(null) as Record<string, QuoteDemoStore>;
  return store.creatorQuotes[creatorId] ??= { quotes: [], quoteOverlayState: null, obsOverlayControl: null, quoteOverlayQueue: [] };
}

type DemoStreamerbotEventLogRecord = {
  eventId: string;
  eventType: StreamerbotEventType;
  balance: number | null;
  payload: Record<string, unknown>;
  occurredAt: string;
};

declare global {
  var __lojaDemoStore: DemoStore | undefined;
}

function getDemoStore(): DemoStore {
  if (!globalThis.__lojaDemoStore) {
    globalThis.__lojaDemoStore = {
      viewers: structuredClone(demoViewers),
      googleAccounts: structuredClone(demoGoogleAccounts),
      googleAccountViewers: structuredClone(demoGoogleAccountViewers),
      viewerLinks: [],
      googleRiscDeliveries: structuredClone(demoGoogleRiscDeliveries),
      balances: structuredClone(demoBalances),
      catalog: structuredClone(demoCatalog),
      ledger: structuredClone(demoLedger),
      quotes: structuredClone(demoQuotes),
      quoteOverlayState: null,
      obsOverlayControl: null,
      quoteOverlayQueue: [],
      redemptions: structuredClone(demoRedemptions),
      bets: structuredClone(demoBetRecords),
      betOptions: structuredClone(demoBetOptions),
      betEntries: structuredClone(demoBetEntries),
      liveLikeGoals: [],
      liveLikeGoalRewards: [],
      gameSuggestions: structuredClone(demoGameSuggestions),
      gameSuggestionBoosts: structuredClone(demoGameSuggestionBoosts),
      creatorSuggestions: structuredClone(demoCreatorSuggestions),
      creatorSuggestionBoosts: structuredClone(demoCreatorSuggestionBoosts),
      videoSuggestions: structuredClone(demoVideoSuggestions),
      videoSuggestionBoosts: structuredClone(demoVideoSuggestionBoosts),
      productRecommendations: structuredClone(demoProductRecommendations),
      bridgeClients: structuredClone(demoBridgeClients),
      streamerbotCounters: [],
      streamerbotEvents: [],
    };
  }

  return globalThis.__lojaDemoStore;
}

function getBalance(store: DemoStore, viewerId: string) {
  const found = store.balances.find((entry) => entry.viewerId === viewerId);
  if (found) {
    return found;
  }

  const created: ViewerBalanceRecord = {
    viewerId,
    currentBalance: 0,
    lifetimeEarned: 0,
    lifetimeSpent: 0,
    lastSyncedAt: new Date().toISOString(),
  };
  store.balances.push(created);
  return created;
}

function createLedgerEntry(
  store: DemoStore,
  entry: Omit<LedgerEntryRecord, "id" | "createdAt"> & { createdAt?: string },
) {
  const created: LedgerEntryRecord = {
    id: randomUUID(),
    createdAt: entry.createdAt ?? new Date().toISOString(),
    ...entry,
  };
  store.ledger.unshift(created);
  return created;
}

function getDemoStreamerbotCounter(
  store: DemoStore,
  counterKey: string,
  scope: NormalizedStreamerbotCounterScope,
) {
  const found = store.streamerbotCounters.find(
    (entry) =>
      entry.key === counterKey &&
      entry.scopeType === scope.scopeType &&
      entry.scopeKey === scope.scopeKey,
  );
  if (found) {
    return found;
  }

  const created = buildDefaultStreamerbotCounter(counterKey, scope);
  store.streamerbotCounters.unshift(created);
  return created;
}

function serializeStreamerbotCounter(
  row: typeof streamerbotCounters.$inferSelect,
): StreamerbotCounterRecord {
  const metadata = row.metadata as Record<string, unknown>;
  const parsedStorageKey = parseStreamerbotCounterStorageKey(row.key);
  const counterKey =
    typeof metadata.counterKey === "string" && metadata.counterKey.trim()
      ? metadata.counterKey.trim().toLowerCase()
      : parsedStorageKey?.counterKey ?? row.key;
  const scope = normalizeStreamerbotCounterScope({
    scopeType:
      typeof metadata.scopeType === "string"
        ? (metadata.scopeType as StreamerbotCounterScopeType)
        : parsedStorageKey?.scopeType ?? null,
    scopeKey:
      typeof metadata.scopeKey === "string"
        ? metadata.scopeKey
        : parsedStorageKey?.scopeKey ?? null,
    scopeLabel: typeof metadata.scopeLabel === "string" ? metadata.scopeLabel : null,
    metadata,
  });

  return {
    key: counterKey,
    scopeType: scope.scopeType,
    scopeKey: scope.scopeKey,
    value: row.value,
    lastResetAt: row.lastResetAt?.toISOString() ?? null,
    updatedAt: row.updatedAt.toISOString(),
    metadata,
  };
}

type CounterDbLike = Pick<NonNullable<ReturnType<typeof getDb>>, "insert" | "select" | "update">;

type StreamerbotCounterCommandResult = {
  mode: "demo" | "database";
  action: StreamerbotCounterCommandAction;
  count: number;
  counter: StreamerbotCounterRecord;
  replyMessage: string;
};

function buildCounterDateKey(occurredAt: Date) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: DAILY_DEATH_COUNTER_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(occurredAt);
  const values = new Map(parts.map((part) => [part.type, part.value]));
  const year = values.get("year");
  const month = values.get("month");
  const day = values.get("day");

  if (!year || !month || !day) {
    throw new Error("daily_death_counter_date_unavailable");
  }

  return `${year}-${month}-${day}`;
}

function isGlobalCounterScope(scope: { scopeType?: string | null }) {
  return scope.scopeType === GLOBAL_COUNTER_SCOPE_TYPE;
}

function buildDeathCountersReply(input: {
  requestedBy?: string | null;
  scopedCount: number;
  scopeType: StreamerbotCounterScopeType;
  scopeLabel?: string | null;
  globalCount?: number;
  dailyCount: number;
}) {
  const prefix = input.requestedBy ? `${input.requestedBy}, ` : "";
  if (input.scopeType === "game") {
    return `${prefix}contador de mortes em ${input.scopeLabel ?? "o jogo ativo"}: ${input.scopedCount}. Contador de mortes do dia: ${input.dailyCount}.`;
  }
  return `${prefix}contador geral de mortes: ${input.globalCount}. Contador de mortes do dia: ${input.dailyCount}.`;
}

async function ensureDailyDeathCounterForDate(input: {
  occurredAt: Date;
  trackingDate: string;
  scope: NormalizedStreamerbotCounterScope;
}) {
  const occurredAt = input.occurredAt.toISOString();
  const dailyMetadata = {
    hiddenFromPublic: true,
    trackingDate: input.trackingDate,
  };
  const dailyCounter = await runStreamerbotCounterCommand({
    action: "get",
    counterKey: DAILY_DEATH_COUNTER_KEY,
    counterLabel: DAILY_DEATH_COUNTER_LABEL,
    scopeType: input.scope.scopeType,
    scopeKey: input.scope.scopeKey,
    scopeLabel: input.scope.scopeLabel,
    occurredAt,
  });
  const trackedDate =
    typeof dailyCounter.counter.metadata.trackingDate === "string"
      ? dailyCounter.counter.metadata.trackingDate
      : null;

  if (trackedDate === input.trackingDate) {
    return dailyCounter;
  }

  return runStreamerbotCounterCommand({
    action: "reset",
    counterKey: DAILY_DEATH_COUNTER_KEY,
    counterLabel: DAILY_DEATH_COUNTER_LABEL,
    scopeType: input.scope.scopeType,
    scopeKey: input.scope.scopeKey,
    scopeLabel: input.scope.scopeLabel,
    occurredAt,
    confirmReset: true,
    resetReason: "new_day",
    metadata: dailyMetadata,
  });
}

function buildStreamerbotCounterSummary(counter: StreamerbotCounterRecord): StreamerbotCounterSummaryRecord {
  const scope = normalizeStreamerbotCounterScope({
    scopeType: counter.scopeType as StreamerbotCounterScopeType,
    scopeKey: counter.scopeKey,
    metadata: counter.metadata,
  });

  return {
    key: counter.key,
    label: normalizeStreamerbotCounterLabel({
      counterKey: counter.key,
      metadata: counter.metadata,
    }),
    scopeType: scope.scopeType,
    scopeKey: scope.scopeKey,
    scopeLabel: scope.scopeLabel,
    value: counter.value,
    lastResetAt: counter.lastResetAt,
    updatedAt: counter.updatedAt,
    lastAction: typeof counter.metadata.lastAction === "string" ? counter.metadata.lastAction : null,
    lastAmount: typeof counter.metadata.lastAmount === "number" ? counter.metadata.lastAmount : null,
    source: typeof counter.metadata.source === "string" ? counter.metadata.source : null,
  };
}

function isMissingStreamerbotCountersTableError(error: unknown) {
  if (!(error instanceof Error)) {
    return false;
  }

  const maybePostgresError = error as Error & {
    code?: string;
    cause?: { code?: string; message?: string };
  };
  const message = `${error.message} ${maybePostgresError.cause?.message ?? ""}`;

  return (
    maybePostgresError.code === "42P01" ||
    maybePostgresError.cause?.code === "42P01" ||
    message.includes('relation "streamerbot_counters" does not exist')
  );
}

function serializePipetzPricingRow(row: StreamerbotCounterRecord | typeof streamerbotCounters.$inferSelect) {
  const metadata = row.metadata as Record<string, unknown>;

  return {
    value: row.value,
    updatedAt: row.updatedAt instanceof Date ? row.updatedAt.toISOString() : row.updatedAt,
    updatedBy: typeof metadata.updatedBy === "string" ? metadata.updatedBy : null,
  };
}

export async function getPipetzPricing(): Promise<PipetzPricingRecord> {
  const db = getDb();
  const keys = Object.values(PIPETZ_PRICING_SETTING_KEYS) as string[];
  const pricing = { ...DEFAULT_PIPETZ_PRICING };

  if (isDemoMode || !db) {
    for (const row of getDemoStore().streamerbotCounters.filter((entry) => keys.includes(entry.key))) {
      const serialized = serializePipetzPricingRow(row);
      const field = Object.entries(PIPETZ_PRICING_SETTING_KEYS).find(([, key]) => key === row.key)?.[0] as
        | keyof typeof PIPETZ_PRICING_SETTING_KEYS
        | undefined;
      if (!field) {
        continue;
      }

      pricing[field] = serialized.value;
      pricing.updatedAt = serialized.updatedAt;
      pricing.updatedBy = serialized.updatedBy;
    }

    return pricing;
  }

  try {
    const rows = await db.select().from(streamerbotCounters).where(inArray(streamerbotCounters.key, keys));
    for (const row of rows) {
      const serialized = serializePipetzPricingRow(row);
      const field = Object.entries(PIPETZ_PRICING_SETTING_KEYS).find(([, key]) => key === row.key)?.[0] as
        | keyof typeof PIPETZ_PRICING_SETTING_KEYS
        | undefined;
      if (!field) {
        continue;
      }

      pricing[field] = serialized.value;
      pricing.updatedAt = serialized.updatedAt;
      pricing.updatedBy = serialized.updatedBy;
    }
  } catch (error) {
    if (!isMissingStreamerbotCountersTableError(error)) {
      throw error;
    }
  }

  return pricing;
}

export async function updatePipetzPricing(input: {
  gameSuggestionCost: number;
  videoSuggestionCost: number;
  quoteOverlayCost: number;
  updatedBy: string | null;
}): Promise<PipetzPricingRecord> {
  const db = getDb();
  const updatedAt = new Date();
  const values = {
    gameSuggestionCost: input.gameSuggestionCost,
    videoSuggestionCost: input.videoSuggestionCost,
    quoteOverlayCost: input.quoteOverlayCost,
  };

  if (isDemoMode || !db) {
    const store = getDemoStore();
    for (const [field, key] of Object.entries(PIPETZ_PRICING_SETTING_KEYS)) {
      const value = values[field as keyof typeof values];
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
          scopeKey: PIPETZ_PRICING_SETTING_SCOPE_KEY,
          value,
          lastResetAt: null,
          updatedAt: updatedAt.toISOString(),
          metadata: {
            setting: field,
            updatedBy: input.updatedBy,
          },
        });
      }
    }

    return getPipetzPricing();
  }

  await db.transaction(async (tx) => {
    for (const [field, key] of Object.entries(PIPETZ_PRICING_SETTING_KEYS)) {
      const value = values[field as keyof typeof values];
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
            scopeKey: PIPETZ_PRICING_SETTING_SCOPE_KEY,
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
              scopeKey: PIPETZ_PRICING_SETTING_SCOPE_KEY,
              updatedBy: input.updatedBy,
            },
          },
        });
    }
  });

  return getPipetzPricing();
}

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

function sanitizePublicCounterSummaries(
  counters: StreamerbotCounterSummaryRecord[],
): StreamerbotCounterSummaryRecord[] {
  const hiddenCounterKeys = new Set([
    "livestream_override",
    "death_counter_active_game",
    "obs_overlay_style",
    DAILY_DEATH_COUNTER_KEY,
    "current_stream_game",
    "creator_area_beta_access",
  ]);

  return counters
    .filter((counter) => !hiddenCounterKeys.has(counter.key) && !counter.key.startsWith("creator_beta_request:"))
    .sort((left, right) => {
    if (left.scopeType !== right.scopeType) {
      return left.scopeType === GLOBAL_COUNTER_SCOPE_TYPE ? -1 : 1;
    }

    const scopeLabelCompare = (left.scopeLabel ?? left.scopeKey).localeCompare(
      right.scopeLabel ?? right.scopeKey,
      "pt-BR",
    );
    if (scopeLabelCompare !== 0) {
      return scopeLabelCompare;
    }

    const labelCompare = left.label.localeCompare(right.label, "pt-BR");
    if (labelCompare !== 0) {
      return labelCompare;
    }

    return left.key.localeCompare(right.key, "pt-BR");
  });
}

async function ensureStreamerbotCounterRow(
  db: CounterDbLike,
  counterKey: string,
  scope: NormalizedStreamerbotCounterScope,
) {
  const storageKey = buildStreamerbotCounterStorageKey(counterKey, scope);

  await db
    .insert(streamerbotCounters)
    .values({
      key: storageKey,
      value: 0,
      lastResetAt: null,
      updatedAt: new Date(),
      metadata: {
        counterKey,
        scopeType: scope.scopeType,
        scopeKey: scope.scopeKey,
        scopeLabel: scope.scopeLabel,
      },
    })
    .onConflictDoNothing();

  const [row] = await db
    .select()
    .from(streamerbotCounters)
    .where(eq(streamerbotCounters.key, storageKey))
    .limit(1);

  return row ?? null;
}

function buildStreamerbotCounterSubject(input: {
  counterLabel: string;
  scopeType: StreamerbotCounterScopeType;
  scopeKey: string;
  scopeLabel?: string | null;
}) {
  const subject = `contador de ${input.counterLabel}`;
  if (input.scopeType === GLOBAL_COUNTER_SCOPE_TYPE) {
    return subject;
  }

  return `${subject} em ${input.scopeLabel ?? humanizeCounterToken(input.scopeKey)}`;
}

function buildStreamerbotCounterReply(input: {
  action: StreamerbotCounterCommandAction;
  count: number;
  amount?: number;
  requestedBy?: string | null;
  counterLabel: string;
  scopeType: StreamerbotCounterScopeType;
  scopeKey: string;
  scopeLabel?: string | null;
}) {
  const prefix = input.requestedBy ? `${input.requestedBy}, ` : "";
  const subject = buildStreamerbotCounterSubject({
    counterLabel: input.counterLabel,
    scopeType: input.scopeType,
    scopeKey: input.scopeKey,
    scopeLabel: input.scopeLabel,
  });

  switch (input.action) {
    case "increment":
      return `${prefix}${subject}: ${input.count}${input.amount && input.amount > 1 ? ` (+${input.amount})` : ""}.`;
    case "decrement":
      return `${prefix}${subject}: ${input.count}${input.amount && input.amount > 1 ? ` (-${input.amount})` : ""}.`;
    case "reset":
      return `${prefix}${subject} resetado. Total atual: ${input.count}.`;
    case "get":
    default:
      return `${prefix}${subject} atual: ${input.count}.`;
  }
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

type ApplyGoogleCrossAccountProtectionEventInput = {
  eventId: string;
  eventType: string;
  googleUserId: string;
  occurredAt?: string | null;
  reason?: string | null;
};

type ApplyGoogleCrossAccountProtectionEventResult = {
  matchedAccountId: string | null;
  crossAccountProtectionState: GoogleAccountRecord["crossAccountProtectionState"] | null;
  sessionsRevokedAt: string | null;
};

type RegisterGoogleRiscDeliveryInput = {
  jti: string;
  eventTypes: string[];
  issuedAt?: string | null;
};

function serializeViewer(row: typeof users.$inferSelect): ViewerRecord {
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

function serializeViewerBalance(row: typeof viewerBalances.$inferSelect): ViewerBalanceRecord {
  return {
    viewerId: row.viewerId,
    currentBalance: row.currentBalance,
    lifetimeEarned: row.lifetimeEarned,
    lifetimeSpent: row.lifetimeSpent,
    lastSyncedAt: row.lastSyncedAt.toISOString(),
  };
}

function serializeGoogleAccount(row: typeof googleAccounts.$inferSelect): GoogleAccountRecord {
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

function serializeGoogleRiscDelivery(row: typeof googleRiscDeliveries.$inferSelect): GoogleRiscDeliveryRecord {
  return {
    jti: row.jti,
    eventTypes: Array.isArray(row.eventTypes) ? (row.eventTypes as string[]) : [],
    receivedAt: row.receivedAt.toISOString(),
    issuedAt: row.issuedAt?.toISOString() ?? null,
    processedAt: row.processedAt?.toISOString() ?? null,
    matchedAccountCount: row.matchedAccountCount,
    lastError: row.lastError,
  };
}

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

function buildViewerRecord(input: {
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

function resolveProtectionEventTimestamp(occurredAt?: string | null) {
  if (!occurredAt) {
    return new Date();
  }

  const parsed = new Date(occurredAt);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

function buildGoogleCrossAccountProtectionMutation(input: ApplyGoogleCrossAccountProtectionEventInput) {
  const effectiveAt = resolveProtectionEventTimestamp(input.occurredAt);
  const mutation = {
    crossAccountProtectionState: "ok" as GoogleAccountRecord["crossAccountProtectionState"],
    crossAccountProtectionEvent: input.eventType,
    crossAccountProtectionReason: input.reason ?? null,
    crossAccountProtectionUpdatedAt: effectiveAt,
    sessionsRevokedAt: undefined as Date | undefined,
  };

  switch (input.eventType) {
    case "https://schemas.openid.net/secevent/risc/event-type/sessions-revoked":
    case "https://schemas.openid.net/secevent/oauth/event-type/tokens-revoked":
      mutation.sessionsRevokedAt = effectiveAt;
      break;
    case "https://schemas.openid.net/secevent/oauth/event-type/token-revoked":
      break;
    case "https://schemas.openid.net/secevent/risc/event-type/account-disabled":
      mutation.crossAccountProtectionState = "google_signin_blocked";
      if (input.reason === "hijacking") {
        mutation.sessionsRevokedAt = effectiveAt;
      }
      break;
    case "https://schemas.openid.net/secevent/risc/event-type/account-enabled":
      mutation.crossAccountProtectionReason = null;
      break;
    case "https://schemas.openid.net/secevent/risc/event-type/account-credential-change-required":
    case "https://schemas.openid.net/secevent/risc/event-type/verification":
    default:
      break;
  }

  return mutation;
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
    const [sourceViewer, targetViewer, sourceBalance, targetBalance, sourceOwnerLink, targetOwnerLink] =
      await Promise.all([
        tx.select().from(users).where(eq(users.id, input.sourceViewerId)).limit(1),
        tx.select().from(users).where(eq(users.id, input.targetViewerId)).limit(1),
        tx.select().from(viewerBalances).where(eq(viewerBalances.viewerId, input.sourceViewerId)).limit(1),
        tx.select().from(viewerBalances).where(eq(viewerBalances.viewerId, input.targetViewerId)).limit(1),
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
    await tx.update(pointLedger).set({ viewerId: input.targetViewerId }).where(eq(pointLedger.viewerId, input.sourceViewerId));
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

    if (targetBalance[0]) {
      await tx
        .update(viewerBalances)
        .set({
          currentBalance: (targetBalance[0].currentBalance ?? 0) + (sourceBalance[0]?.currentBalance ?? 0),
          lifetimeEarned: (targetBalance[0].lifetimeEarned ?? 0) + (sourceBalance[0]?.lifetimeEarned ?? 0),
          lifetimeSpent: (targetBalance[0].lifetimeSpent ?? 0) + (sourceBalance[0]?.lifetimeSpent ?? 0),
          lastSyncedAt:
            sourceBalance[0] && sourceBalance[0].lastSyncedAt > targetBalance[0].lastSyncedAt
              ? sourceBalance[0].lastSyncedAt
              : targetBalance[0].lastSyncedAt,
        })
        .where(eq(viewerBalances.viewerId, input.targetViewerId));
    } else if (sourceBalance[0]) {
      await tx.insert(viewerBalances).values({
        viewerId: input.targetViewerId,
        currentBalance: sourceBalance[0].currentBalance,
        lifetimeEarned: sourceBalance[0].lifetimeEarned,
        lifetimeSpent: sourceBalance[0].lifetimeSpent,
        lastSyncedAt: sourceBalance[0].lastSyncedAt,
      });
    }

    await tx.delete(viewerBalances).where(eq(viewerBalances.viewerId, input.sourceViewerId));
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

function getDemoViewerById(store: DemoStore, viewerId: string) {
  return store.viewers.find((entry) => entry.id === viewerId) ?? null;
}

function getDemoViewerByYoutubeChannelId(store: DemoStore, youtubeChannelId: string) {
  return store.viewers.find((entry) => entry.youtubeChannelId === youtubeChannelId) ?? null;
}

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

function getDemoGoogleAccountViewerLinks(store: DemoStore, googleAccountId: string) {
  return store.googleAccountViewers.filter((entry) => entry.googleAccountId === googleAccountId);
}

function getDemoViewerGoogleAccountLink(store: DemoStore, viewerId: string) {
  return store.googleAccountViewers.find((entry) => entry.viewerId === viewerId) ?? null;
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

function serializeLiveLikeGoal(row: typeof liveLikeGoals.$inferSelect): LiveLikeGoalRecord {
  return {
    id: row.id,
    label: row.label,
    targetLikeCount: row.targetLikeCount,
    rewardAmount: row.rewardAmount,
    isActive: row.isActive,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function serializeLiveLikeGoalReward(
  row: typeof liveLikeGoalRewards.$inferSelect,
): LiveLikeGoalRewardRecord {
  return {
    id: row.id,
    goalId: row.goalId,
    broadcastId: row.broadcastId,
    likeCount: row.likeCount,
    rewardAmount: row.rewardAmount,
    rewardedViewerCount: row.rewardedViewerCount,
    totalAmount: row.totalAmount,
    paidAt: row.paidAt.toISOString(),
  };
}

function buildLiveLikeGoalAdminRecord(
  goal: LiveLikeGoalRecord,
  rewards: LiveLikeGoalRewardRecord[],
): LiveLikeGoalAdminRecord {
  return {
    ...goal,
    lastReward:
      rewards
        .filter((reward) => reward.goalId === goal.id)
        .sort((a, b) => b.paidAt.localeCompare(a.paidAt))[0] ?? null,
  };
}

function readNumberFromPayload(payload: Record<string, unknown>, key: string) {
  const value = payload[key];
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function readStringFromPayload(payload: Record<string, unknown>, key: string) {
  const value = payload[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, unknown>;
}

function readLikeCountFromStreamerbotEvent(input: {
  balance?: number | null;
  payload: Record<string, unknown>;
}) {
  const likeCount =
    readNumberFromPayload(input.payload, "likeCount") ??
    readNumberFromPayload(input.payload, "balance") ??
    input.balance ??
    0;

  return Math.max(0, Math.floor(likeCount));
}

function buildStreamerbotEventLogPayload(input: {
  eventType: StreamerbotEventType;
  balance?: number;
  payload: Record<string, unknown>;
}) {
  if (input.eventType !== "like_count_update") {
    return input.payload;
  }

  return {
    ...input.payload,
    likeCount: readLikeCountFromStreamerbotEvent(input),
  };
}

function buildLiveLikeGoalOverlayState(
  goals: LiveLikeGoalRecord[],
  latestEvent: {
    balance?: number | null;
    occurredAt: string;
    payload: Record<string, unknown>;
  } | null,
): LiveLikeGoalOverlayStateRecord {
  const currentLikeCount = latestEvent ? readLikeCountFromStreamerbotEvent(latestEvent) : 0;
  const activeGoals = goals
    .filter((goal) => goal.isActive)
    .sort((left, right) => left.targetLikeCount - right.targetLikeCount);
  const goal =
    activeGoals.find((entry) => entry.targetLikeCount > currentLikeCount) ??
    activeGoals[activeGoals.length - 1] ??
    null;

  return {
    currentLikeCount,
    updatedAt: latestEvent?.occurredAt ?? null,
    broadcastId: latestEvent ? readStringFromPayload(latestEvent.payload, "broadcastId") : null,
    goal,
    progressPercent: goal
      ? Math.min(100, Math.round((currentLikeCount / goal.targetLikeCount) * 100))
      : 0,
    remainingLikes: goal ? Math.max(goal.targetLikeCount - currentLikeCount, 0) : null,
    isGoalReached: goal ? currentLikeCount >= goal.targetLikeCount : false,
  };
}

function readSubscriberName(input: {
  viewer?: ViewerRecord | null;
  viewerExternalId?: string | null;
  payload: Record<string, unknown>;
}) {
  return (
    input.viewer?.youtubeDisplayName ||
    readStringFromPayload(input.payload, "youtubeDisplayName") ||
    readStringFromPayload(input.payload, "displayName") ||
    readStringFromPayload(input.payload, "user") ||
    input.viewerExternalId ||
    "Nova pessoa"
  );
}

function buildSubscriberAlert(input: {
  eventId: string;
  viewerExternalId: string | null;
  payload: Record<string, unknown>;
  occurredAt: string;
  viewer?: ViewerRecord | null;
}): SubscriberAlertRecord {
  const youtubeHandle =
    input.viewer?.youtubeHandle ??
    normalizeYoutubeHandle(readStringFromPayload(input.payload, "youtubeHandle") ?? undefined);

  return {
    eventId: input.eventId,
    viewerExternalId: input.viewerExternalId,
    displayName: readSubscriberName(input),
    youtubeHandle,
    occurredAt: input.occurredAt,
    broadcastId: readStringFromPayload(input.payload, "broadcastId"),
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

function serializeCreatorSuggestion(row: typeof creatorSuggestions.$inferSelect): CreatorSuggestionRecord {
  return {
    id: row.id,
    viewerId: row.viewerId,
    slug: row.slug,
    name: row.name,
    channelUrl: row.channelUrl,
    platform: row.platform as CreatorSuggestionRecord["platform"],
    category: row.category ?? null,
    reason: row.reason ?? null,
    status: row.status as CreatorSuggestionRecord["status"],
    totalVotes: row.totalVotes,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function serializeCreatorSuggestionBoost(
  row: typeof creatorSuggestionBoosts.$inferSelect,
): CreatorSuggestionBoostRecord {
  return {
    id: row.id,
    suggestionId: row.suggestionId,
    viewerId: row.viewerId,
    amount: row.amount,
    createdAt: row.createdAt.toISOString(),
  };
}

function serializeQuote(row: typeof quotes.$inferSelect): QuoteRecord {
  return {
    creatorId: row.creatorId,
    id: row.id,
    quoteNumber: row.quoteNumber,
    body: row.body,
    createdByViewerId: row.createdByViewerId,
    createdByDisplayName: row.createdByDisplayName,
    createdByYoutubeHandle: row.createdByYoutubeHandle ?? null,
    source: row.source,
    createdAt: row.createdAt.toISOString(),
  };
}

function serializeQuoteOverlayState(
  row: typeof quoteOverlayState.$inferSelect,
): QuoteOverlayStateRecord {
  return {
    creatorId: row.creatorId,
    slot: row.slot,
    overlayId: row.overlayId,
    quoteNumber: row.quoteNumber,
    quoteBody: row.quoteBody,
    createdByDisplayName: row.createdByDisplayName,
    createdByYoutubeHandle: row.createdByYoutubeHandle ?? null,
    requestedByViewerId: row.requestedByViewerId,
    requestedByDisplayName: row.requestedByDisplayName,
    requestedByYoutubeHandle: row.requestedByYoutubeHandle ?? null,
    source: row.source,
    cost: row.cost,
    activatedAt: row.activatedAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
  };
}

function buildDefaultObsOverlayControl(context: CreatorContext, now = new Date()): ObsOverlayControlRecord {
  const creatorId = requireCreatorContext(context);
  return {
    creatorId,
    key: OBS_OVERLAY_CONTROL_KEY,
    status: "active",
    pausedAt: null,
    resumedAt: null,
    updatedAt: now.toISOString(),
    updatedBy: null,
    lastError: null,
  };
}

function isMissingObsOverlayTablesError(error: unknown) {
  if (!(error instanceof Error)) {
    return false;
  }

  const maybePostgresError = error as Error & {
    code?: string;
    cause?: { code?: string; message?: string };
  };
  const message = `${error.message} ${maybePostgresError.cause?.message ?? ""}`;

  return (
    maybePostgresError.code === "42P01" ||
    maybePostgresError.cause?.code === "42P01" ||
    ((maybePostgresError.code === "42703" || maybePostgresError.cause?.code === "42703") && message.includes("creator_id")) ||
    message.includes('relation "quote_overlay_queue" does not exist') ||
    message.includes('relation "obs_overlay_control" does not exist')
  );
}

function serializeObsOverlayControl(
  row: typeof obsOverlayControl.$inferSelect,
): ObsOverlayControlRecord {
  return {
    creatorId: row.creatorId,
    key: row.key,
    status: row.status as ObsOverlayControlRecord["status"],
    pausedAt: row.pausedAt?.toISOString() ?? null,
    resumedAt: row.resumedAt?.toISOString() ?? null,
    updatedAt: row.updatedAt.toISOString(),
    updatedBy: row.updatedBy ?? null,
    lastError: row.lastError ?? null,
  };
}

function serializeQuoteOverlayQueue(
  row: typeof quoteOverlayQueue.$inferSelect,
): QuoteOverlayQueueRecord {
  return {
    creatorId: row.creatorId,
    id: row.id,
    quoteNumber: row.quoteNumber,
    quoteBody: row.quoteBody,
    createdByDisplayName: row.createdByDisplayName,
    createdByYoutubeHandle: row.createdByYoutubeHandle ?? null,
    requestedByViewerId: row.requestedByViewerId,
    requestedByDisplayName: row.requestedByDisplayName,
    requestedByYoutubeHandle: row.requestedByYoutubeHandle ?? null,
    source: row.source,
    cost: row.cost,
    displayDurationSeconds: row.displayDurationSeconds,
    status: row.status as QuoteOverlayQueueRecord["status"],
    queuedAt: row.queuedAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    processedAt: row.processedAt?.toISOString() ?? null,
    cancelledAt: row.cancelledAt?.toISOString() ?? null,
    failureReason: row.failureReason ?? null,
  };
}

export async function getObsOverlayControlRecord(context: CreatorContext): Promise<ObsOverlayControlRecord> {
  const creatorId = requireCreatorContext(context);
  const db = getDb();
  if (!isDemoMode && !db) throw new Error("database_unavailable");

  if (isDemoMode || !db) {
    const store = getQuoteDemoStore(context);
    store.obsOverlayControl ??= buildDefaultObsOverlayControl(context);
    return store.obsOverlayControl;
  }

  const [control] = await db
    .select()
    .from(obsOverlayControl)
    .where(and(eq(obsOverlayControl.creatorId, creatorId), eq(obsOverlayControl.key, OBS_OVERLAY_CONTROL_KEY)))
    .limit(1);

  return control ? serializeObsOverlayControl(control) : buildDefaultObsOverlayControl(context);
}

function buildQuoteOverlayQueueRecord(context: CreatorContext, input: {
  quote: QuoteRecord;
  viewer: ViewerRecord;
  source: string;
  cost: number;
  displayDurationSeconds: number;
}) {
  const creatorId = requireCreatorContext(context);
  if (input.quote.creatorId !== creatorId) throw new Error("quote_not_found");
  const queuedAt = new Date();
  return {
    creatorId,
    id: randomUUID(),
    quoteNumber: input.quote.quoteNumber,
    quoteBody: input.quote.body,
    createdByDisplayName: input.quote.createdByDisplayName,
    createdByYoutubeHandle: input.quote.createdByYoutubeHandle,
    requestedByViewerId: input.viewer.id,
    requestedByDisplayName: input.viewer.youtubeDisplayName,
    requestedByYoutubeHandle: input.viewer.youtubeHandle ?? null,
    source: input.source,
    cost: input.cost,
    displayDurationSeconds: input.displayDurationSeconds,
    status: "queued",
    queuedAt: queuedAt.toISOString(),
    expiresAt: new Date(queuedAt.getTime() + QUOTE_OVERLAY_QUEUE_TTL_MS).toISOString(),
    processedAt: null,
    cancelledAt: null,
    failureReason: null,
  } satisfies QuoteOverlayQueueRecord;
}

function buildQuoteOverlayState(context: CreatorContext, input: {
  quote: QuoteRecord;
  viewer: ViewerRecord;
  source: string;
  cost?: number;
  durationSeconds?: number;
}) {
  const creatorId = requireCreatorContext(context);
  if (input.quote.creatorId !== creatorId) throw new Error("quote_not_found");
  const activatedAt = new Date();
  const expiresAt = new Date(
    activatedAt.getTime() + (input.durationSeconds ?? QUOTE_OVERLAY_DURATION_SECONDS) * 1000,
  );

  return {
    creatorId,
    slot: QUOTE_OVERLAY_SLOT,
    overlayId: randomUUID(),
    quoteNumber: input.quote.quoteNumber,
    quoteBody: input.quote.body,
    createdByDisplayName: input.quote.createdByDisplayName,
    createdByYoutubeHandle: input.quote.createdByYoutubeHandle,
    requestedByViewerId: input.viewer.id,
    requestedByDisplayName: input.viewer.youtubeDisplayName,
    requestedByYoutubeHandle: input.viewer.youtubeHandle ?? null,
    source: input.source,
    cost: input.cost ?? QUOTE_OVERLAY_COST,
    activatedAt: activatedAt.toISOString(),
    expiresAt: expiresAt.toISOString(),
  } satisfies QuoteOverlayStateRecord;
}

function isQuoteOverlayActive(overlay: QuoteOverlayStateRecord | null, now = Date.now()) {
  if (!overlay) {
    return false;
  }

  return new Date(overlay.expiresAt).getTime() > now;
}

type SerializableProductRecommendationRow = Omit<
  typeof productRecommendations.$inferSelect,
  "moderationStatus" | "creatorId"
> & {
  moderationStatus?: string | null;
};

function normalizeProductRecommendationModerationStatus(
  value: string | null | undefined,
): ProductRecommendationRecord["moderationStatus"] {
  return value === "pending" || value === "approved" || value === "rejected"
    ? value
    : "approved";
}

function serializeProductRecommendation(row: SerializableProductRecommendationRow): ProductRecommendationRecord {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    category: row.category as ProductRecommendationRecord["category"],
    context: row.context,
    imageUrl: row.imageUrl,
    href: row.href,
    storeLabel: row.storeLabel,
    linkKind: row.linkKind as ProductRecommendationRecord["linkKind"],
    moderationStatus: normalizeProductRecommendationModerationStatus(row.moderationStatus),
    isActive: row.isActive,
    sortOrder: row.sortOrder,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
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

function buildCreatorSuggestionWithMeta(params: {
  suggestion: CreatorSuggestionRecord;
  viewer: ViewerRecord | null;
  boosts?: CreatorSuggestionBoostRecord[];
}): CreatorSuggestionWithMeta {
  const boosts = params.boosts ?? [];
  return {
    ...params.suggestion,
    suggestedBy: params.viewer?.youtubeDisplayName ?? "Viewer",
    suggestedByYoutubeHandle: params.viewer?.youtubeHandle ?? null,
    viewerBoostTotal: boosts.reduce((sum, entry) => sum + entry.amount, 0),
  };
}

function listDemoQuotes(context: CreatorContext) {
  requireCreatorContext(context);
  const store = getQuoteDemoStore(context);
  return [...store.quotes].sort((a, b) => a.quoteNumber - b.quoteNumber);
}

export async function listQuotes(context: CreatorContext) {
  const creatorId = requireCreatorContext(context);
  const db = getDb();
  if (!isDemoMode && !db) throw new Error("database_unavailable");

  if (isDemoMode || !db) {
    return [...listDemoQuotes(context)].sort((a, b) => b.quoteNumber - a.quoteNumber);
  }

  const rows = await db.select().from(quotes).where(eq(quotes.creatorId, creatorId)).orderBy(desc(quotes.quoteNumber));
  return rows.map(serializeQuote);
}

export async function createQuoteRecord(context: CreatorContext, input: {
  body: string;
  viewer: ViewerRecord;
  source: string;
}) {
  const creatorId = requireCreatorContext(context);
  const body = input.body.trim();
  if (!body) {
    throw new Error("quote_text_required");
  }

  const db = getDb();
  if (!isDemoMode && !db) throw new Error("database_unavailable");
  if (isDemoMode || !db) {
    const store = getQuoteDemoStore(context);
    const nextQuoteNumber =
      store.quotes.reduce((highest, entry) => Math.max(highest, entry.quoteNumber), 0) + 1;
    const createdAt = new Date().toISOString();
    const quote: QuoteRecord = {
      creatorId,
      id: randomUUID(),
      quoteNumber: nextQuoteNumber,
      body,
      createdByViewerId: input.viewer.id,
      createdByDisplayName: input.viewer.youtubeDisplayName,
      createdByYoutubeHandle: input.viewer.youtubeHandle ?? null,
      source: input.source,
      createdAt,
    };
    store.quotes.push(quote);
    return quote;
  }

  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(42002, hashtext(${creatorId}))`);
    const [latestQuote] = await tx
      .select({ quoteNumber: quotes.quoteNumber })
      .from(quotes)
      .where(eq(quotes.creatorId, creatorId))
      .orderBy(desc(quotes.quoteNumber))
      .limit(1);

    const [createdQuote] = await tx
      .insert(quotes)
      .values({
        creatorId,
        id: randomUUID(),
        quoteNumber: (latestQuote?.quoteNumber ?? 0) + 1,
        body,
        createdByViewerId: input.viewer.id,
        createdByDisplayName: input.viewer.youtubeDisplayName,
        createdByYoutubeHandle: input.viewer.youtubeHandle ?? null,
        source: input.source,
        createdAt: new Date(),
      })
      .returning();

    if (!createdQuote) {
      throw new Error("quote_create_failed");
    }

    return serializeQuote(createdQuote);
  });
}

async function getQuoteRecord(context: CreatorContext, input: { quoteId?: number | null }) {
  const creatorId = requireCreatorContext(context);
  const quoteId = input.quoteId ?? null;
  const db = getDb();
  if (!isDemoMode && !db) throw new Error("database_unavailable");

  if (isDemoMode || !db) {
    const quotes = listDemoQuotes(context);
    if (quotes.length === 0) {
      throw new Error("quote_list_empty");
    }

    if (quoteId) {
      const found = quotes.find((entry) => entry.quoteNumber === quoteId);
      if (!found) {
        throw new Error("quote_not_found");
      }
      return found;
    }

    return quotes[Math.floor(Math.random() * quotes.length)]!;
  }

  if (quoteId) {
    const [quote] = await db
      .select()
      .from(quotes)
      .where(and(eq(quotes.creatorId, creatorId), eq(quotes.quoteNumber, quoteId)))
      .limit(1);

    if (!quote) {
      throw new Error("quote_not_found");
    }

    return serializeQuote(quote);
  }

  const allQuotes = await db.select().from(quotes).where(eq(quotes.creatorId, creatorId)).orderBy(desc(quotes.quoteNumber));
  if (allQuotes.length === 0) {
    throw new Error("quote_list_empty");
  }

  return serializeQuote(allQuotes[Math.floor(Math.random() * allQuotes.length)]!);
}

export async function getActiveQuoteOverlay(context: CreatorContext) {
  const creatorId = requireCreatorContext(context);
  const now = Date.now();
  const db = getDb();
  if (!isDemoMode && !db) throw new Error("database_unavailable");

  if (isDemoMode || !db) {
    const overlay = getQuoteDemoStore(context).quoteOverlayState;
    return isQuoteOverlayActive(overlay, now) ? overlay : null;
  }

  const [overlay] = await db
    .select()
    .from(quoteOverlayState)
    .where(and(eq(quoteOverlayState.creatorId, creatorId), eq(quoteOverlayState.slot, QUOTE_OVERLAY_SLOT)))
    .limit(1);

  if (!overlay) {
    return null;
  }

  const serialized = serializeQuoteOverlayState(overlay);
  return isQuoteOverlayActive(serialized, now) ? serialized : null;
}

async function refundQueuedQuoteOverlay(
  context: CreatorContext,
  queueEntry: QuoteOverlayQueueRecord,
  reason: "cancelled" | "expired" | "failed",
) {
  const creatorId = requireCreatorContext(context);
  requireDefaultCreatorCapability(context);
  if (queueEntry.creatorId !== creatorId) throw new Error("quote_not_found");
  const db = getDb();
  if (!isDemoMode && !db) throw new Error("database_unavailable");

  if (isDemoMode || !db) {
    const balance = getBalance(getDemoStore(), queueEntry.requestedByViewerId);
    balance.currentBalance += queueEntry.cost;
    balance.lifetimeSpent = Math.max(0, balance.lifetimeSpent - queueEntry.cost);
    balance.lastSyncedAt = new Date().toISOString();
    createLedgerEntry(getDemoStore(), {
      viewerId: queueEntry.requestedByViewerId,
      kind: "quote_overlay_debit",
      amount: queueEntry.cost,
      source: queueEntry.source,
      externalEventId: null,
      metadata: {
        queueId: queueEntry.id,
        quoteNumber: queueEntry.quoteNumber,
        refundReason: reason,
      },
    });
    return;
  }

  await db.transaction(async (tx) => {
    await tx
      .update(viewerBalances)
      .set({
        currentBalance: sql`${viewerBalances.currentBalance} + ${queueEntry.cost}`,
        lifetimeSpent: sql`greatest(${viewerBalances.lifetimeSpent} - ${queueEntry.cost}, 0)`,
        lastSyncedAt: new Date(),
      })
      .where(eq(viewerBalances.viewerId, queueEntry.requestedByViewerId));

    await tx.insert(pointLedger).values({
      creatorId,
      id: randomUUID(),
      viewerId: queueEntry.requestedByViewerId,
      kind: "quote_overlay_debit",
      amount: queueEntry.cost,
      source: queueEntry.source,
      externalEventId: null,
      metadata: {
        queueId: queueEntry.id,
        quoteNumber: queueEntry.quoteNumber,
        refundReason: reason,
      },
      createdAt: new Date(),
    });
  });
}

async function expireQueuedQuoteOverlays(context: CreatorContext) {
  const creatorId = requireCreatorContext(context);
  requireDefaultCreatorCapability(context);
  const now = new Date();
  const db = getDb();
  if (!isDemoMode && !db) throw new Error("database_unavailable");

  if (isDemoMode || !db) {
    const store = getQuoteDemoStore(context);
    const expired = store.quoteOverlayQueue.filter(
      (entry) => entry.status === "queued" && new Date(entry.expiresAt).getTime() <= now.getTime(),
    );
    for (const entry of expired) {
      entry.status = "expired";
      entry.cancelledAt = now.toISOString();
      entry.failureReason = "queue_expired";
      await refundQueuedQuoteOverlay(context, entry, "expired");
    }
    return expired.length;
  }

  const expiredRows = await db
    .update(quoteOverlayQueue)
    .set({
      status: "expired",
      cancelledAt: now,
      failureReason: "queue_expired",
    })
    .where(and(eq(quoteOverlayQueue.creatorId, creatorId), eq(quoteOverlayQueue.status, "queued"), lt(quoteOverlayQueue.expiresAt, now)))
    .returning();

  for (const row of expiredRows) {
    await refundQueuedQuoteOverlay(context, serializeQuoteOverlayQueue(row), "expired");
  }

  return expiredRows.length;
}

async function enqueueQuoteOverlay(context: CreatorContext, input: {
  quote: QuoteRecord;
  viewer: ViewerRecord;
  source: string;
  cost: number;
  displayDurationSeconds: number;
}) {
  const creatorId = requireCreatorContext(context);
  requireDefaultCreatorCapability(context);
  if (input.quote.creatorId !== creatorId) throw new Error("quote_not_found");
  await requireActiveLivestream({
    failureError: "livestream_not_live",
  });
  await expireQueuedQuoteOverlays(context);

  const queued = buildQuoteOverlayQueueRecord(context, input);
  const db = getDb();
  if (!isDemoMode && !db) throw new Error("database_unavailable");

  if (isDemoMode || !db) {
    const store = getQuoteDemoStore(context);
    const pendingCount = store.quoteOverlayQueue.filter((entry) => entry.status === "queued").length;
    if (pendingCount >= QUOTE_OVERLAY_QUEUE_LIMIT) {
      throw new Error("quote_overlay_queue_full");
    }

    const balance = getBalance(getDemoStore(), input.viewer.id);
    if (balance.currentBalance < input.cost) {
      throw new Error("saldo_insuficiente");
    }

    balance.currentBalance -= input.cost;
    balance.lifetimeSpent += input.cost;
    balance.lastSyncedAt = queued.queuedAt;
    createLedgerEntry(getDemoStore(), {
      viewerId: input.viewer.id,
      kind: "quote_overlay_debit",
      amount: -input.cost,
      source: input.source,
      externalEventId: null,
      metadata: {
        queueId: queued.id,
        quoteNumber: input.quote.quoteNumber,
        queued: true,
        durationSeconds: input.displayDurationSeconds,
      },
      createdAt: queued.queuedAt,
    });
    store.quoteOverlayQueue.push(queued);
    return queued;
  }

  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${QUOTE_OVERLAY_LOCK_KEY}, hashtext(${creatorId}))`);

    const [{ pendingCount }] = await tx
      .select({ pendingCount: sql<number>`count(*)::int` })
      .from(quoteOverlayQueue)
      .where(and(eq(quoteOverlayQueue.creatorId, creatorId), eq(quoteOverlayQueue.status, "queued")));

    if ((pendingCount ?? 0) >= QUOTE_OVERLAY_QUEUE_LIMIT) {
      throw new Error("quote_overlay_queue_full");
    }

    const debitedBalances = await tx
      .update(viewerBalances)
      .set({
        currentBalance: sql`${viewerBalances.currentBalance} - ${input.cost}`,
        lifetimeSpent: sql`${viewerBalances.lifetimeSpent} + ${input.cost}`,
        lastSyncedAt: new Date(queued.queuedAt),
      })
      .where(
        and(
          eq(viewerBalances.viewerId, input.viewer.id),
          gte(viewerBalances.currentBalance, input.cost),
        ),
      )
      .returning({ viewerId: viewerBalances.viewerId });

    if (debitedBalances.length === 0) {
      throw new Error("saldo_insuficiente");
    }

    await tx.insert(pointLedger).values({
      creatorId,
      id: randomUUID(),
      viewerId: input.viewer.id,
      kind: "quote_overlay_debit",
      amount: -input.cost,
      source: input.source,
      externalEventId: null,
      metadata: {
        queueId: queued.id,
        quoteNumber: input.quote.quoteNumber,
        queued: true,
        durationSeconds: input.displayDurationSeconds,
      },
      createdAt: new Date(queued.queuedAt),
    });

    const [created] = await tx
      .insert(quoteOverlayQueue)
      .values({
        creatorId,
        id: queued.id,
        quoteNumber: queued.quoteNumber,
        quoteBody: queued.quoteBody,
        createdByDisplayName: queued.createdByDisplayName,
        createdByYoutubeHandle: queued.createdByYoutubeHandle,
        requestedByViewerId: queued.requestedByViewerId,
        requestedByDisplayName: queued.requestedByDisplayName,
        requestedByYoutubeHandle: queued.requestedByYoutubeHandle,
        source: queued.source,
        cost: queued.cost,
        displayDurationSeconds: queued.displayDurationSeconds,
        status: queued.status,
        queuedAt: new Date(queued.queuedAt),
        expiresAt: new Date(queued.expiresAt),
      })
      .returning();

    return serializeQuoteOverlayQueue(created!);
  });
}

async function hasPendingQuoteOverlayQueue(context: CreatorContext) {
  const creatorId = requireCreatorContext(context);
  requireDefaultCreatorCapability(context);
  await expireQueuedQuoteOverlays(context);
  const db = getDb();
  if (!isDemoMode && !db) throw new Error("database_unavailable");

  if (isDemoMode || !db) {
    return getQuoteDemoStore(context).quoteOverlayQueue.some((entry) => entry.status === "queued");
  }

  const [entry] = await db
    .select({ id: quoteOverlayQueue.id })
    .from(quoteOverlayQueue)
    .where(and(eq(quoteOverlayQueue.creatorId, creatorId), eq(quoteOverlayQueue.status, "queued")))
    .limit(1);

  return Boolean(entry);
}

async function activateQuoteOverlay(context: CreatorContext, input: {
  quote: QuoteRecord;
  viewer: ViewerRecord;
  source: string;
  cost?: number;
  durationSeconds?: number;
  debit?: boolean;
  queueId?: string | null;
}) {
  const creatorId = requireCreatorContext(context);
  requireDefaultCreatorCapability(context);
  if (input.quote.creatorId !== creatorId) throw new Error("quote_not_found");
  await requireActiveLivestream({
    failureError: "livestream_not_live",
  });

  const cost = input.cost ?? QUOTE_OVERLAY_COST;
  const overlay = buildQuoteOverlayState(context, {
    quote: input.quote,
    viewer: input.viewer,
    source: input.source,
    cost,
    durationSeconds: input.durationSeconds,
  });

  const db = getDb();
  if (!isDemoMode && !db) throw new Error("database_unavailable");
  const shouldDebit = input.debit ?? true;
  if (isDemoMode || !db) {
    const store = getQuoteDemoStore(context);
    const activeOverlay = store.quoteOverlayState;
    if (isQuoteOverlayActive(activeOverlay)) {
      throw new Error("quote_overlay_busy");
    }

    if (shouldDebit) {
      const balance = getBalance(getDemoStore(), input.viewer.id);
      if (balance.currentBalance < cost) {
        throw new Error("saldo_insuficiente");
      }

      balance.currentBalance -= cost;
      balance.lifetimeSpent += cost;
      balance.lastSyncedAt = overlay.activatedAt;

      createLedgerEntry(getDemoStore(), {
        viewerId: input.viewer.id,
        kind: "quote_overlay_debit",
        amount: -cost,
        source: input.source,
        externalEventId: null,
        metadata: {
          overlayId: overlay.overlayId,
          queueId: input.queueId ?? null,
          quoteNumber: input.quote.quoteNumber,
          durationSeconds: input.durationSeconds ?? QUOTE_OVERLAY_DURATION_SECONDS,
        },
        createdAt: overlay.activatedAt,
      });
    }

    store.quoteOverlayState = overlay;
    return overlay;
  }

  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${QUOTE_OVERLAY_LOCK_KEY}, hashtext(${creatorId}))`);

    const [existingOverlay] = await tx
      .select()
      .from(quoteOverlayState)
      .where(and(eq(quoteOverlayState.creatorId, creatorId), eq(quoteOverlayState.slot, QUOTE_OVERLAY_SLOT)))
      .limit(1);

    if (existingOverlay && existingOverlay.expiresAt.getTime() > Date.now()) {
      throw new Error("quote_overlay_busy");
    }

    if (shouldDebit) {
      const debitedBalances = await tx
        .update(viewerBalances)
        .set({
          currentBalance: sql`${viewerBalances.currentBalance} - ${cost}`,
          lifetimeSpent: sql`${viewerBalances.lifetimeSpent} + ${cost}`,
          lastSyncedAt: new Date(overlay.activatedAt),
        })
        .where(
          and(
            eq(viewerBalances.viewerId, input.viewer.id),
            gte(viewerBalances.currentBalance, cost),
          ),
        )
        .returning({ viewerId: viewerBalances.viewerId });

      if (debitedBalances.length === 0) {
        throw new Error("saldo_insuficiente");
      }

      await tx.insert(pointLedger).values({
      creatorId,
        id: randomUUID(),
        viewerId: input.viewer.id,
        kind: "quote_overlay_debit",
        amount: -cost,
        source: input.source,
        externalEventId: null,
        metadata: {
          overlayId: overlay.overlayId,
          queueId: input.queueId ?? null,
          quoteNumber: input.quote.quoteNumber,
          durationSeconds: input.durationSeconds ?? QUOTE_OVERLAY_DURATION_SECONDS,
        },
        createdAt: new Date(overlay.activatedAt),
      });
    }

    await tx
      .insert(quoteOverlayState)
      .values({
        creatorId,
        slot: overlay.slot,
        overlayId: overlay.overlayId,
        quoteNumber: overlay.quoteNumber,
        quoteBody: overlay.quoteBody,
        createdByDisplayName: overlay.createdByDisplayName,
        createdByYoutubeHandle: overlay.createdByYoutubeHandle,
        requestedByViewerId: overlay.requestedByViewerId,
        requestedByDisplayName: overlay.requestedByDisplayName,
        requestedByYoutubeHandle: overlay.requestedByYoutubeHandle,
        source: overlay.source,
        cost: overlay.cost,
        activatedAt: new Date(overlay.activatedAt),
        expiresAt: new Date(overlay.expiresAt),
      })
      .onConflictDoUpdate({
        target: [quoteOverlayState.creatorId, quoteOverlayState.slot],
        set: {
          overlayId: overlay.overlayId,
          quoteNumber: overlay.quoteNumber,
          quoteBody: overlay.quoteBody,
          createdByDisplayName: overlay.createdByDisplayName,
          createdByYoutubeHandle: overlay.createdByYoutubeHandle,
          requestedByViewerId: overlay.requestedByViewerId,
          requestedByDisplayName: overlay.requestedByDisplayName,
          requestedByYoutubeHandle: overlay.requestedByYoutubeHandle,
          source: overlay.source,
          cost: overlay.cost,
          activatedAt: new Date(overlay.activatedAt),
          expiresAt: new Date(overlay.expiresAt),
        },
      });
  });

  return overlay;
}

async function activateQueuedQuoteOverlay(context: CreatorContext, entry: QuoteOverlayQueueRecord) {
  const creatorId = requireCreatorContext(context);
  requireDefaultCreatorCapability(context);
  if (entry.creatorId !== creatorId) throw new Error("quote_not_found");
  const viewer = await withViewerById(entry.requestedByViewerId);
  if (!viewer) {
    throw new Error("viewer_not_ready");
  }

  const quote: QuoteRecord = {
    creatorId,
    id: `queued:${entry.id}`,
    quoteNumber: entry.quoteNumber,
    body: entry.quoteBody,
    createdByViewerId: "",
    createdByDisplayName: entry.createdByDisplayName,
    createdByYoutubeHandle: entry.createdByYoutubeHandle,
    source: entry.source,
    createdAt: entry.queuedAt,
  };

  return activateQuoteOverlay(context, {
    quote,
    viewer,
    source: entry.source,
    cost: entry.cost,
    durationSeconds: entry.displayDurationSeconds,
    debit: false,
    queueId: entry.id,
  });
}

export async function processNextQueuedQuoteOverlay(context: CreatorContext) {
  const creatorId = requireCreatorContext(context);
  requireDefaultCreatorCapability(context);
  const control = await getObsOverlayControlRecord(context);
  if (control.status === "paused") {
    return null;
  }

  await expireQueuedQuoteOverlays(context);

  const activeOverlay = await getActiveQuoteOverlay(context);
  if (activeOverlay) {
    return activeOverlay;
  }

  const db = getDb();
  if (!isDemoMode && !db) throw new Error("database_unavailable");
  if (isDemoMode || !db) {
    const store = getQuoteDemoStore(context);
    const entry = [...store.quoteOverlayQueue]
      .filter((item) => item.status === "queued")
      .sort((left, right) => +new Date(left.queuedAt) - +new Date(right.queuedAt))[0];

    if (!entry) {
      return null;
    }

    entry.status = "processing";
    try {
      const overlay = await activateQueuedQuoteOverlay(context, entry);
      entry.status = "completed";
      entry.processedAt = overlay.activatedAt;
      return overlay;
    } catch (error) {
      entry.status = "failed";
      entry.cancelledAt = new Date().toISOString();
      entry.failureReason = error instanceof Error ? error.message : "queue_processing_failed";
      await refundQueuedQuoteOverlay(context, entry, "failed");
      throw error;
    }
  }

  const [claimed] = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${QUOTE_OVERLAY_LOCK_KEY}, hashtext(${creatorId}))`);

    const [entry] = await tx
      .select()
      .from(quoteOverlayQueue)
      .where(and(eq(quoteOverlayQueue.creatorId, creatorId), eq(quoteOverlayQueue.status, "queued")))
      .orderBy(quoteOverlayQueue.queuedAt)
      .limit(1);

    if (!entry) {
      return [];
    }

    return tx
      .update(quoteOverlayQueue)
      .set({ status: "processing" })
      .where(and(eq(quoteOverlayQueue.creatorId, creatorId), eq(quoteOverlayQueue.id, entry.id)))
      .returning();
  });

  if (!claimed) {
    return null;
  }

  const queued = serializeQuoteOverlayQueue(claimed);
  try {
    const overlay = await activateQueuedQuoteOverlay(context, queued);
    await db
      .update(quoteOverlayQueue)
      .set({
        status: "completed",
        processedAt: new Date(overlay.activatedAt),
      })
      .where(and(eq(quoteOverlayQueue.creatorId, creatorId), eq(quoteOverlayQueue.id, queued.id)));
    return overlay;
  } catch (error) {
    const message = error instanceof Error ? error.message : "queue_processing_failed";
    await db
      .update(quoteOverlayQueue)
      .set({
        status: "failed",
        cancelledAt: new Date(),
        failureReason: message,
      })
      .where(and(eq(quoteOverlayQueue.creatorId, creatorId), eq(quoteOverlayQueue.id, queued.id)));
    await refundQueuedQuoteOverlay(context, queued, "failed");
    throw error;
  }
}

async function requestQuoteOverlay(context: CreatorContext, input: {
  quote: QuoteRecord;
  viewer: ViewerRecord;
  source: string;
  durationSeconds?: number;
}) {
  const creatorId = requireCreatorContext(context);
  requireDefaultCreatorCapability(context);
  if (input.quote.creatorId !== creatorId) throw new Error("quote_not_found");
  const control = await getObsOverlayControlRecord(context);
  const cost = (await getPipetzPricing()).quoteOverlayCost;
  const displayDurationSeconds = input.durationSeconds ?? QUOTE_OVERLAY_DURATION_SECONDS;

  if (control.status === "paused" || (await hasPendingQuoteOverlayQueue(context))) {
    const queued = await enqueueQuoteOverlay(context, {
      quote: input.quote,
      viewer: input.viewer,
      source: input.source,
      cost,
      displayDurationSeconds,
    });

    return {
      mode: "queued" as const,
      queued,
    };
  }

  const overlay = await activateQuoteOverlay(context, {
    quote: input.quote,
    viewer: input.viewer,
    source: input.source,
    cost,
    durationSeconds: displayDurationSeconds,
  });

  return {
    mode: "activated" as const,
    overlay,
  };
}

export async function getObsOverlayAdminStatus(context: CreatorContext): Promise<ObsOverlayAdminStatusRecord> {
  const creatorId = requireCreatorContext(context);
  requireDefaultCreatorCapability(context);
  try {
    await expireQueuedQuoteOverlays(context);
    const [control, activeOverlay, overlayStyle] = await Promise.all([
      getObsOverlayControlRecord(context),
      getActiveQuoteOverlay(context),
      getObsOverlayStyleConfig(),
    ]);
    const db = getDb();
    if (!isDemoMode && !db) throw new Error("database_unavailable");

    if (isDemoMode || !db) {
      const queue = [...getQuoteDemoStore(context).quoteOverlayQueue];
      const pending = queue
        .filter((entry) => entry.status === "queued")
        .sort((left, right) => +new Date(left.queuedAt) - +new Date(right.queuedAt));

      return {
        control,
        overlayStyle,
        activeOverlay,
        pending,
        pendingCount: pending.length,
        processingCount: queue.filter((entry) => entry.status === "processing").length,
        failedCount: queue.filter((entry) => entry.status === "failed").length,
      };
    }

    const queue = (await db
      .select()
      .from(quoteOverlayQueue)
      .where(eq(quoteOverlayQueue.creatorId, creatorId))
      .orderBy(quoteOverlayQueue.queuedAt)
      .limit(50)).map(serializeQuoteOverlayQueue);
    const pending = queue.filter((entry) => entry.status === "queued");

    return {
      control,
      overlayStyle,
      activeOverlay,
      pending,
      pendingCount: pending.length,
      processingCount: queue.filter((entry) => entry.status === "processing").length,
      failedCount: queue.filter((entry) => entry.status === "failed").length,
    };
  } catch (error) {
    if (!isMissingObsOverlayTablesError(error)) {
      throw error;
    }

    return {
      control: {
        ...buildDefaultObsOverlayControl(context),
        status: "error",
        lastError: "Migração pendente: atualize as tabelas de frases e overlays.",
      },
      overlayStyle: await getObsOverlayStyleConfig(),
      activeOverlay: null,
      pending: [],
      pendingCount: 0,
      processingCount: 0,
      failedCount: 0,
    };
  }
}

export async function setObsOverlayPaused(context: CreatorContext, input: { paused: boolean; updatedBy?: string | null }) {
  const creatorId = requireCreatorContext(context);
  requireDefaultCreatorCapability(context);
  const now = new Date();
  const db = getDb();
  if (!isDemoMode && !db) throw new Error("database_unavailable");

  if (isDemoMode || !db) {
    const store = getQuoteDemoStore(context);
    store.obsOverlayControl = {
      ...(store.obsOverlayControl ?? buildDefaultObsOverlayControl(context, now)),
      status: input.paused ? "paused" : "active",
      pausedAt: input.paused ? now.toISOString() : store.obsOverlayControl?.pausedAt ?? null,
      resumedAt: input.paused ? store.obsOverlayControl?.resumedAt ?? null : now.toISOString(),
      updatedAt: now.toISOString(),
      updatedBy: input.updatedBy ?? null,
      lastError: null,
    };
    if (!input.paused) {
      await processNextQueuedQuoteOverlay(context);
    }
    return getObsOverlayAdminStatus(context);
  }

  await db
    .insert(obsOverlayControl)
    .values({
      creatorId,
      key: OBS_OVERLAY_CONTROL_KEY,
      status: input.paused ? "paused" : "active",
      pausedAt: input.paused ? now : null,
      resumedAt: input.paused ? null : now,
      updatedAt: now,
      updatedBy: input.updatedBy ?? null,
      lastError: null,
    })
    .onConflictDoUpdate({
      target: [obsOverlayControl.creatorId, obsOverlayControl.key],
      set: {
        status: input.paused ? "paused" : "active",
        pausedAt: input.paused ? now : sql`${obsOverlayControl.pausedAt}`,
        resumedAt: input.paused ? sql`${obsOverlayControl.resumedAt}` : now,
        updatedAt: now,
        updatedBy: input.updatedBy ?? null,
        lastError: null,
      },
    });

  if (!input.paused) {
    await processNextQueuedQuoteOverlay(context);
  }

  return getObsOverlayAdminStatus(context);
}

export async function cancelQueuedQuoteOverlays(context: CreatorContext, input: { updatedBy?: string | null }) {
  const creatorId = requireCreatorContext(context);
  requireDefaultCreatorCapability(context);
  const now = new Date();
  const db = getDb();
  if (!isDemoMode && !db) throw new Error("database_unavailable");

  if (isDemoMode || !db) {
    const store = getQuoteDemoStore(context);
    const pending = store.quoteOverlayQueue.filter((entry) => entry.status === "queued");
    for (const entry of pending) {
      entry.status = "cancelled";
      entry.cancelledAt = now.toISOString();
      entry.failureReason = "cancelled_by_admin";
      await refundQueuedQuoteOverlay(context, entry, "cancelled");
    }
    store.obsOverlayControl = {
      ...(store.obsOverlayControl ?? buildDefaultObsOverlayControl(context, now)),
      updatedAt: now.toISOString(),
      updatedBy: input.updatedBy ?? null,
    };
    return getObsOverlayAdminStatus(context);
  }

  const cancelled = await db
    .update(quoteOverlayQueue)
    .set({
      status: "cancelled",
      cancelledAt: now,
      failureReason: "cancelled_by_admin",
    })
    .where(and(eq(quoteOverlayQueue.creatorId, creatorId), eq(quoteOverlayQueue.status, "queued")))
    .returning();

  for (const row of cancelled) {
    await refundQueuedQuoteOverlay(context, serializeQuoteOverlayQueue(row), "cancelled");
  }

  await db
    .insert(obsOverlayControl)
    .values({
      creatorId,
      key: OBS_OVERLAY_CONTROL_KEY,
      status: "active",
      pausedAt: null,
      resumedAt: null,
      updatedAt: now,
      updatedBy: input.updatedBy ?? null,
      lastError: null,
    })
    .onConflictDoUpdate({
      target: [obsOverlayControl.creatorId, obsOverlayControl.key],
      set: {
        updatedAt: now,
        updatedBy: input.updatedBy ?? null,
      },
    });

  return getObsOverlayAdminStatus(context);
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

function listDemoCreatorSuggestions(
  viewerId?: string | null,
  options?: { featured?: boolean; includeFeatured?: boolean },
) {
  const store = getDemoStore();
  const viewerBoosts = viewerId
    ? store.creatorSuggestionBoosts.filter((entry) => entry.viewerId === viewerId)
    : [];
  const featured = options?.featured ?? false;
  const includeFeatured = options?.includeFeatured ?? false;

  return [...store.creatorSuggestions]
    .filter((entry) =>
      includeFeatured ? true : featured ? entry.status === "featured" : entry.status !== "featured",
    )
    .sort((a, b) => {
      if (featured) {
        if (b.totalVotes !== a.totalVotes) {
          return b.totalVotes - a.totalVotes;
        }

        return +new Date(b.createdAt) - +new Date(a.createdAt);
      }

      if (b.totalVotes !== a.totalVotes) {
        return b.totalVotes - a.totalVotes;
      }

      return +new Date(b.createdAt) - +new Date(a.createdAt);
    })
    .map((suggestion) =>
      buildCreatorSuggestionWithMeta({
        suggestion,
        viewer: getDemoViewerById(store, suggestion.viewerId),
        boosts: viewerBoosts.filter((entry) => entry.suggestionId === suggestion.id),
      }),
    );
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

function parseExplicitLivestreamState(payload: Record<string, unknown>) {
  const raw = payload.isLive;
  if (typeof raw === "boolean") {
    return raw;
  }

  if (typeof raw === "string") {
    const normalized = raw.trim().toLowerCase();
    if (normalized === "true" || normalized === "1" || normalized === "yes") {
      return true;
    }
    if (normalized === "false" || normalized === "0" || normalized === "no") {
      return false;
    }
  }

  return null;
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

function isMissingCreatorSuggestionSchemaError(error: unknown) {
  const tableNames = [
    '"creator_suggestions"',
    '"creator_suggestion_boosts"',
    "creator_suggestions",
    "creator_suggestion_boosts",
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

function isMissingProductRecommendationSchemaError(error: unknown) {
  const tableNames = ['"product_recommendations"', "product_recommendations"];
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

function isMissingCounterSchemaError(error: unknown) {
  const tableNames = ['"streamerbot_counters"', "streamerbot_counters"];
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

function listDemoStreamerbotCounters() {
  const store = getDemoStore();
  return sanitizePublicCounterSummaries(store.streamerbotCounters.map(buildStreamerbotCounterSummary));
}

async function withGoogleAccountById(googleAccountId: string) {
  const db = getDb();

  if (isDemoMode || !db) {
    return getDemoStore().googleAccounts.find((entry) => entry.id === googleAccountId) ?? null;
  }

  const [account] = await db.select().from(googleAccounts).where(eq(googleAccounts.id, googleAccountId)).limit(1);
  return account ? serializeGoogleAccount(account) : null;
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

async function withViewerById(viewerId: string) {
  const db = getDb();

  if (isDemoMode || !db) {
    return getDemoViewerById(getDemoStore(), viewerId);
  }

  const [viewer] = await db.select().from(users).where(eq(users.id, viewerId)).limit(1);
  return viewer ? serializeViewer(viewer) : null;
}

async function withViewerByYoutubeChannelId(youtubeChannelId: string) {
  const db = getDb();

  if (isDemoMode || !db) {
    return getDemoViewerByYoutubeChannelId(getDemoStore(), youtubeChannelId);
  }

  const [viewer] = await db.select().from(users).where(eq(users.youtubeChannelId, youtubeChannelId)).limit(1);
  return viewer ? serializeViewer(viewer) : null;
}

async function withGoogleAccountViewerLinkByViewerId(viewerId: string) {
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

async function resolveUnifiedViewerForLinkedChannel(viewer: ViewerRecord) {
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
    const [sourceBalance, targetBalance] = await Promise.all([
      tx.select().from(viewerBalances).where(eq(viewerBalances.viewerId, input.sourceViewerId)).limit(1),
      tx.select().from(viewerBalances).where(eq(viewerBalances.viewerId, input.targetViewerId)).limit(1),
    ]);

    if (!sourceBalance[0]) {
      return;
    }

    if (targetBalance[0]) {
      await tx
        .update(viewerBalances)
        .set({
          currentBalance: (targetBalance[0].currentBalance ?? 0) + (sourceBalance[0].currentBalance ?? 0),
          lifetimeEarned: (targetBalance[0].lifetimeEarned ?? 0) + (sourceBalance[0].lifetimeEarned ?? 0),
          lifetimeSpent: (targetBalance[0].lifetimeSpent ?? 0) + (sourceBalance[0].lifetimeSpent ?? 0),
          lastSyncedAt:
            sourceBalance[0].lastSyncedAt > targetBalance[0].lastSyncedAt
              ? sourceBalance[0].lastSyncedAt
              : targetBalance[0].lastSyncedAt,
        })
        .where(eq(viewerBalances.viewerId, input.targetViewerId));
    } else {
      await tx.insert(viewerBalances).values({
        viewerId: input.targetViewerId,
        currentBalance: sourceBalance[0].currentBalance,
        lifetimeEarned: sourceBalance[0].lifetimeEarned,
        lifetimeSpent: sourceBalance[0].lifetimeSpent,
        lastSyncedAt: sourceBalance[0].lastSyncedAt,
      });
    }

    await tx
      .update(viewerBalances)
      .set({
        currentBalance: 0,
        lifetimeEarned: 0,
        lifetimeSpent: 0,
        lastSyncedAt: new Date(),
      })
      .where(eq(viewerBalances.viewerId, input.sourceViewerId));

    await tx
      .update(pointLedger)
      .set({ viewerId: input.targetViewerId })
      .where(eq(pointLedger.viewerId, input.sourceViewerId));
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
      await tx.delete(viewerBalances).where(eq(viewerBalances.viewerId, viewerId));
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

export async function registerGoogleRiscDelivery(input: RegisterGoogleRiscDeliveryInput) {
  const db = getDb();
  const issuedAt = resolveProtectionEventTimestamp(input.issuedAt);

  if (isDemoMode || !db) {
    const store = getDemoStore();
    const existing = store.googleRiscDeliveries.find((entry) => entry.jti === input.jti);
    if (existing) {
      return {
        accepted: false,
        delivery: existing,
      };
    }

    const created: GoogleRiscDeliveryRecord = {
      jti: input.jti,
      eventTypes: [...input.eventTypes],
      receivedAt: new Date().toISOString(),
      issuedAt: issuedAt.toISOString(),
      processedAt: null,
      matchedAccountCount: 0,
      lastError: null,
    };
    store.googleRiscDeliveries.unshift(created);
    return {
      accepted: true,
      delivery: created,
    };
  }

  const inserted = await db
    .insert(googleRiscDeliveries)
    .values({
      jti: input.jti,
      eventTypes: input.eventTypes,
      issuedAt,
      processedAt: null,
      matchedAccountCount: 0,
      lastError: null,
    })
    .onConflictDoNothing({
      target: [googleRiscDeliveries.jti],
    })
    .returning();

  if (inserted.length > 0) {
    return {
      accepted: true,
      delivery: serializeGoogleRiscDelivery(inserted[0]!),
    };
  }

  const [existing] = await db.select().from(googleRiscDeliveries).where(eq(googleRiscDeliveries.jti, input.jti)).limit(1);
  return {
    accepted: false,
    delivery: existing ? serializeGoogleRiscDelivery(existing) : null,
  };
}

export async function finalizeGoogleRiscDelivery(input: {
  jti: string;
  matchedAccountCount: number;
  lastError?: string | null;
}) {
  const db = getDb();

  if (isDemoMode || !db) {
    const store = getDemoStore();
    const existing = store.googleRiscDeliveries.find((entry) => entry.jti === input.jti);
    if (!existing) {
      return null;
    }

    existing.processedAt = new Date().toISOString();
    existing.matchedAccountCount = input.matchedAccountCount;
    existing.lastError = input.lastError ?? null;
    return existing;
  }

  const [updated] = await db
    .update(googleRiscDeliveries)
    .set({
      processedAt: new Date(),
      matchedAccountCount: input.matchedAccountCount,
      lastError: input.lastError ?? null,
    })
    .where(eq(googleRiscDeliveries.jti, input.jti))
    .returning();

  return updated ? serializeGoogleRiscDelivery(updated) : null;
}

export async function applyGoogleCrossAccountProtectionEvent(
  input: ApplyGoogleCrossAccountProtectionEventInput,
): Promise<ApplyGoogleCrossAccountProtectionEventResult> {
  const mutation = buildGoogleCrossAccountProtectionMutation(input);
  const db = getDb();

  if (isDemoMode || !db) {
    const account = getDemoStore().googleAccounts.find((entry) => entry.googleUserId === input.googleUserId) ?? null;
    if (!account) {
      return {
        matchedAccountId: null,
        crossAccountProtectionState: null,
        sessionsRevokedAt: null,
      };
    }

    account.crossAccountProtectionState = mutation.crossAccountProtectionState;
    account.crossAccountProtectionEvent = mutation.crossAccountProtectionEvent;
    account.crossAccountProtectionReason = mutation.crossAccountProtectionReason;
    account.crossAccountProtectionUpdatedAt = mutation.crossAccountProtectionUpdatedAt.toISOString();
    if (mutation.sessionsRevokedAt) {
      account.sessionsRevokedAt = mutation.sessionsRevokedAt.toISOString();
    }

    return {
      matchedAccountId: account.id,
      crossAccountProtectionState: account.crossAccountProtectionState,
      sessionsRevokedAt: account.sessionsRevokedAt,
    };
  }

  const [existing] = await db
    .select()
    .from(googleAccounts)
    .where(eq(googleAccounts.googleUserId, input.googleUserId))
    .limit(1);
  if (!existing) {
    return {
      matchedAccountId: null,
      crossAccountProtectionState: null,
      sessionsRevokedAt: null,
    };
  }

  await db
    .update(googleAccounts)
    .set({
      crossAccountProtectionState: mutation.crossAccountProtectionState,
      crossAccountProtectionEvent: mutation.crossAccountProtectionEvent,
      crossAccountProtectionReason: mutation.crossAccountProtectionReason,
      crossAccountProtectionUpdatedAt: mutation.crossAccountProtectionUpdatedAt,
      ...(mutation.sessionsRevokedAt ? { sessionsRevokedAt: mutation.sessionsRevokedAt } : {}),
    })
    .where(eq(googleAccounts.id, existing.id));

  return {
    matchedAccountId: existing.id,
    crossAccountProtectionState: mutation.crossAccountProtectionState,
    sessionsRevokedAt: mutation.sessionsRevokedAt?.toISOString() ?? existing.sessionsRevokedAt?.toISOString() ?? null,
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

      await db.insert(viewerBalances).values({
        viewerId: viewer.id,
        currentBalance: 0,
        lifetimeEarned: 0,
        lifetimeSpent: 0,
        lastSyncedAt: new Date(),
      });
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

    await db.insert(viewerBalances).values({
      viewerId: preferredViewer.id,
      currentBalance: 0,
      lifetimeEarned: 0,
      lifetimeSpent: 0,
      lastSyncedAt: new Date(),
    });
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

export async function getCatalog() {
  const db = getDb();

  if (isDemoMode || !db) {
    return getDemoStore().catalog;
  }

  const rows = await db.select().from(catalogItems).orderBy(desc(catalogItems.isFeatured), catalogItems.cost);
  return rows.map((row) => ({
    ...row,
    type: row.type as CatalogItemRecord["type"],
    stock: row.stock,
    previewImageUrl: row.previewImageUrl,
    streamerbotArgsTemplate: row.streamerbotArgsTemplate as Record<string, unknown>,
  }));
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

export async function listCreatorSuggestions(
  viewerId?: string | null,
  options?: { includeFeatured?: boolean },
) {
  const db = getDb();
  const includeFeatured = options?.includeFeatured ?? false;

  if (isDemoMode || !db) {
    return listDemoCreatorSuggestions(viewerId, { includeFeatured });
  }

  let suggestionRows: Array<typeof creatorSuggestions.$inferSelect>;
  let boostRows: Array<typeof creatorSuggestionBoosts.$inferSelect>;

  try {
    [suggestionRows, boostRows] = await Promise.all([
      // Community inspirations live in the same tables; the legacy flow only ever sees Ludylops'.
      includeFeatured
        ? db
            .select()
            .from(creatorSuggestions)
            .where(eq(creatorSuggestions.creatorId, DEFAULT_CREATOR_ID))
            .orderBy(desc(creatorSuggestions.totalVotes), desc(creatorSuggestions.createdAt))
        : db
            .select()
            .from(creatorSuggestions)
            .where(and(eq(creatorSuggestions.creatorId, DEFAULT_CREATOR_ID), sql`${creatorSuggestions.status} <> 'featured'`))
            .orderBy(desc(creatorSuggestions.totalVotes), desc(creatorSuggestions.createdAt)),
      viewerId
        ? db.select().from(creatorSuggestionBoosts).where(and(eq(creatorSuggestionBoosts.creatorId, DEFAULT_CREATOR_ID), eq(creatorSuggestionBoosts.viewerId, viewerId)))
        : Promise.resolve([]),
    ]);
  } catch (error) {
    if (isMissingCreatorSuggestionSchemaError(error)) {
      return listDemoCreatorSuggestions(viewerId, { featured: false });
    }
    throw error;
  }

  const serializedSuggestions = suggestionRows.map(serializeCreatorSuggestion);
  const viewerIds = [...new Set(serializedSuggestions.map((entry) => entry.viewerId))];
  const suggestionViewers = viewerIds.length
    ? await db.select().from(users).where(inArray(users.id, viewerIds))
    : [];
  const viewerMap = new Map(suggestionViewers.map((row) => [row.id, serializeViewer(row)]));
  const serializedBoosts = boostRows.map(serializeCreatorSuggestionBoost);

  return serializedSuggestions.map((suggestion) =>
    buildCreatorSuggestionWithMeta({
      suggestion,
      viewer: viewerMap.get(suggestion.viewerId) ?? null,
      boosts: serializedBoosts.filter((entry) => entry.suggestionId === suggestion.id),
    }),
  );
}

export async function listFeaturedCreatorSuggestions() {
  const db = getDb();

  if (isDemoMode || !db) {
    return listDemoCreatorSuggestions(null, { featured: true });
  }

  let suggestionRows: Array<typeof creatorSuggestions.$inferSelect>;

  try {
    suggestionRows = await db
      .select()
      .from(creatorSuggestions)
      .where(and(eq(creatorSuggestions.creatorId, DEFAULT_CREATOR_ID), eq(creatorSuggestions.status, "featured")))
      .orderBy(
        desc(creatorSuggestions.totalVotes),
        desc(creatorSuggestions.createdAt),
        desc(creatorSuggestions.name),
      );
  } catch (error) {
    if (isMissingCreatorSuggestionSchemaError(error)) {
      return listDemoCreatorSuggestions(null, { featured: true });
    }
    throw error;
  }

  const serializedSuggestions = suggestionRows.map(serializeCreatorSuggestion);
  const viewerIds = [...new Set(serializedSuggestions.map((entry) => entry.viewerId))];
  const suggestionViewers = viewerIds.length
    ? await db.select().from(users).where(inArray(users.id, viewerIds))
    : [];
  const viewerMap = new Map(suggestionViewers.map((row) => [row.id, serializeViewer(row)]));

  return serializedSuggestions.map((suggestion) =>
    buildCreatorSuggestionWithMeta({
      suggestion,
      viewer: viewerMap.get(suggestion.viewerId) ?? null,
      boosts: [],
    }),
  );
}

export async function listAdminCreatorSuggestions() {
  return listCreatorSuggestions(null, { includeFeatured: true });
}

export async function deleteCreatorSuggestion(suggestionId: string) {
  const db = getDb();

  if (isDemoMode || !db) {
    const store = getDemoStore();
    const suggestionIndex = store.creatorSuggestions.findIndex((entry) => entry.id === suggestionId);
    if (suggestionIndex < 0) {
      throw new Error("suggestion_not_found");
    }

    const [deleted] = store.creatorSuggestions.splice(suggestionIndex, 1);
    store.creatorSuggestionBoosts = store.creatorSuggestionBoosts.filter(
      (entry) => entry.suggestionId !== suggestionId,
    );

    if (!deleted) {
      throw new Error("suggestion_not_found");
    }

    return deleted;
  }

  try {
    let deleted: typeof creatorSuggestions.$inferSelect | undefined;

    await db.transaction(async (tx) => {
      await tx
        .delete(creatorSuggestionBoosts)
        .where(and(eq(creatorSuggestionBoosts.creatorId, DEFAULT_CREATOR_ID), eq(creatorSuggestionBoosts.suggestionId, suggestionId)));

      [deleted] = await tx
        .delete(creatorSuggestions)
        .where(and(eq(creatorSuggestions.creatorId, DEFAULT_CREATOR_ID), eq(creatorSuggestions.id, suggestionId)))
        .returning();

      if (!deleted) {
        throw new Error("suggestion_not_found");
      }
    });

    if (!deleted) {
      throw new Error("suggestion_not_found");
    }

    return serializeCreatorSuggestion(deleted);
  } catch (error) {
    if (isMissingCreatorSuggestionSchemaError(error)) {
      const store = getDemoStore();
      const suggestionIndex = store.creatorSuggestions.findIndex((entry) => entry.id === suggestionId);
      if (suggestionIndex < 0) {
        throw new Error("suggestion_not_found");
      }

      const [deleted] = store.creatorSuggestions.splice(suggestionIndex, 1);
      store.creatorSuggestionBoosts = store.creatorSuggestionBoosts.filter(
        (entry) => entry.suggestionId !== suggestionId,
      );

      if (!deleted) {
        throw new Error("suggestion_not_found");
      }

      return deleted;
    }

    throw error;
  }
}

export async function listStreamerbotCounters() {
  const db = getDb();

  if (isDemoMode || !db) {
    return listDemoStreamerbotCounters();
  }

  let rows: Array<typeof streamerbotCounters.$inferSelect>;

  try {
    rows = await db.select().from(streamerbotCounters);
  } catch (error) {
    if (isMissingCounterSchemaError(error)) {
      return [];
    }
    throw error;
  }

  return sanitizePublicCounterSummaries(rows.map(serializeStreamerbotCounter).map(buildStreamerbotCounterSummary));
}

export async function listAdminStreamerbotCounters() {
  const db = getDb();
  if (isDemoMode || !db) {
    return listDemoStreamerbotCounters();
  }

  try {
    const rows = await db.select().from(streamerbotCounters);
    return rows
      .filter((row) => !row.key.startsWith("creator_beta_request:"))
      .map(serializeStreamerbotCounter)
      .map(buildStreamerbotCounterSummary);
  } catch (error) {
    if (isMissingCounterSchemaError(error)) {
      return [];
    }
    throw error;
  }
}

export async function listProductRecommendations(options?: {
  includeInactive?: boolean;
}) {
  const includeInactive = options?.includeInactive ?? false;
  const db = getDb();

  if (isDemoMode || !db) {
    const store = getDemoStore();
    const source = includeInactive
      ? store.productRecommendations
      : store.productRecommendations.filter(
          (entry) => entry.isActive && (entry.moderationStatus ?? "approved") === "approved",
        );

    return [...source].sort((a, b) => {
      if (a.sortOrder !== b.sortOrder) {
        return a.sortOrder - b.sortOrder;
      }
      return a.name.localeCompare(b.name);
    });
  }

  try {
    const rows = includeInactive
      ? await db
          .select()
          .from(productRecommendations)
          .where(eq(productRecommendations.creatorId, DEFAULT_CREATOR_ID))
          .orderBy(productRecommendations.sortOrder, productRecommendations.name)
      : await db
          .select()
          .from(productRecommendations)
          .where(
            and(
              eq(productRecommendations.creatorId, DEFAULT_CREATOR_ID),
              eq(productRecommendations.isActive, true),
              eq(productRecommendations.moderationStatus, "approved"),
            ),
          )
          .orderBy(productRecommendations.sortOrder, productRecommendations.name);

    return rows.map(serializeProductRecommendation);
  } catch (error) {
    if (isMissingProductRecommendationSchemaError(error)) {
      try {
        const legacyRows = includeInactive
          ? await db
              .select({
                id: productRecommendations.id,
                slug: productRecommendations.slug,
                name: productRecommendations.name,
                category: productRecommendations.category,
                context: productRecommendations.context,
                imageUrl: productRecommendations.imageUrl,
                href: productRecommendations.href,
                storeLabel: productRecommendations.storeLabel,
                linkKind: productRecommendations.linkKind,
                isActive: productRecommendations.isActive,
                sortOrder: productRecommendations.sortOrder,
                createdAt: productRecommendations.createdAt,
                updatedAt: productRecommendations.updatedAt,
              })
              .from(productRecommendations)
              .where(eq(productRecommendations.creatorId, DEFAULT_CREATOR_ID))
              .orderBy(productRecommendations.sortOrder, productRecommendations.name)
          : await db
              .select({
                id: productRecommendations.id,
                slug: productRecommendations.slug,
                name: productRecommendations.name,
                category: productRecommendations.category,
                context: productRecommendations.context,
                imageUrl: productRecommendations.imageUrl,
                href: productRecommendations.href,
                storeLabel: productRecommendations.storeLabel,
                linkKind: productRecommendations.linkKind,
                isActive: productRecommendations.isActive,
                sortOrder: productRecommendations.sortOrder,
                createdAt: productRecommendations.createdAt,
                updatedAt: productRecommendations.updatedAt,
              })
              .from(productRecommendations)
              .where(and(eq(productRecommendations.creatorId, DEFAULT_CREATOR_ID), eq(productRecommendations.isActive, true)))
              .orderBy(productRecommendations.sortOrder, productRecommendations.name);

        return legacyRows.map((row) =>
          serializeProductRecommendation({ ...row, moderationStatus: "approved" }),
        );
      } catch (legacyError) {
        if (!isMissingProductRecommendationSchemaError(legacyError)) {
          throw legacyError;
        }

        const store = getDemoStore();
        const source = includeInactive
          ? store.productRecommendations
          : store.productRecommendations.filter(
              (entry) => entry.isActive && (entry.moderationStatus ?? "approved") === "approved",
            );

        return [...source].sort((a, b) => {
          if (a.sortOrder !== b.sortOrder) {
            return a.sortOrder - b.sortOrder;
          }
          return a.name.localeCompare(b.name);
        });
      }
    }
    throw error;
  }
}

export async function listAdminProductRecommendations() {
  return listProductRecommendations({ includeInactive: true });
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

    const [debited] = await tx
      .update(viewerBalances)
      .set({
        currentBalance: sql`${viewerBalances.currentBalance} - ${creationCost}`,
        lifetimeSpent: sql`${viewerBalances.lifetimeSpent} + ${creationCost}`,
        lastSyncedAt: createdAt,
      })
      .where(
        and(
          eq(viewerBalances.viewerId, input.viewerId),
          gte(viewerBalances.currentBalance, creationCost),
        ),
      )
      .returning({ viewerId: viewerBalances.viewerId });
    if (!debited) {
      throw new Error("saldo_insuficiente");
    }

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

    await tx.insert(pointLedger).values({
      id: randomUUID(),
      viewerId: input.viewerId,
      kind: "game_suggestion_creation",
      amount: -creationCost,
      source,
      externalEventId: null,
      metadata: { suggestionId, slug, cost: creationCost },
      createdAt,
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
    const [debited] = await tx
      .update(viewerBalances)
      .set({
        currentBalance: sql`${viewerBalances.currentBalance} - ${input.amount}`,
        lifetimeSpent: sql`${viewerBalances.lifetimeSpent} + ${input.amount}`,
        lastSyncedAt: now,
      })
      .where(
        and(
          eq(viewerBalances.viewerId, input.viewerId),
          gte(viewerBalances.currentBalance, input.amount),
        ),
      )
      .returning({ viewerId: viewerBalances.viewerId });
    if (!debited) {
      throw new Error("saldo_insuficiente");
    }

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

    await tx.insert(pointLedger).values({
      id: randomUUID(),
      viewerId: input.viewerId,
      kind: "game_suggestion_boost",
      amount: -input.amount,
      source: input.source,
      externalEventId: null,
      metadata: { suggestionId: input.suggestionId },
      createdAt: now,
    });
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

export async function createCreatorSuggestion(input: {
  viewerId: string;
  name: string;
  channelUrl: string;
  platform: CreatorSuggestionRecord["platform"];
  category?: string | null;
  reason?: string | null;
  source?: string;
}) {
  const viewer = await withViewerById(input.viewerId);
  if (!viewer) {
    throw new Error("Viewer nao encontrado.");
  }

  const name = input.name.trim();
  const channelUrl = input.channelUrl.trim();
  const platform = input.platform;
  const category = input.category?.trim() || null;
  const reason = input.reason?.trim() || null;
  const slug = slugify(name);
  if (!slug || !channelUrl) {
    throw new Error("invalid_creator");
  }

  const source = input.source ?? "web";
  const suggestionId = randomUUID();
  const creationCost = CREATOR_SUGGESTION_CREATION_COST;
  const db = getDb();
  if (isDemoMode || !db) {
    const store = getDemoStore();
    const duplicate = store.creatorSuggestions.find(
      (entry) =>
        (entry.slug === slug || entry.channelUrl.toLowerCase() === channelUrl.toLowerCase()) &&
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

    const suggestion: CreatorSuggestionRecord = {
      id: suggestionId,
      viewerId: input.viewerId,
      slug,
      name,
      channelUrl,
      platform,
      category,
      reason,
      status: "open",
      totalVotes: 0,
      createdAt,
      updatedAt: createdAt,
    };
    store.creatorSuggestions.unshift(suggestion);

    createLedgerEntry(store, {
      viewerId: input.viewerId,
      kind: "creator_suggestion_creation",
      amount: -creationCost,
      source,
      externalEventId: null,
      metadata: { suggestionId, slug, channelUrl, cost: creationCost },
      createdAt,
    });

    return buildCreatorSuggestionWithMeta({ suggestion, viewer, boosts: [] });
  }

  const createdAt = new Date();
  await db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(creatorSuggestions)
      .where(
        and(
          eq(creatorSuggestions.creatorId, DEFAULT_CREATOR_ID),
          sql`(${creatorSuggestions.slug} = ${slug} or lower(${creatorSuggestions.channelUrl}) = ${channelUrl.toLowerCase()})`,
          inArray(creatorSuggestions.status, ["open", "accepted"]),
        ),
      )
      .limit(1);
    if (existing) {
      throw new Error("suggestion_already_exists");
    }

    const [debited] = await tx
      .update(viewerBalances)
      .set({
        currentBalance: sql`${viewerBalances.currentBalance} - ${creationCost}`,
        lifetimeSpent: sql`${viewerBalances.lifetimeSpent} + ${creationCost}`,
        lastSyncedAt: createdAt,
      })
      .where(
        and(
          eq(viewerBalances.viewerId, input.viewerId),
          gte(viewerBalances.currentBalance, creationCost),
        ),
      )
      .returning({ viewerId: viewerBalances.viewerId });
    if (!debited) {
      throw new Error("saldo_insuficiente");
    }

    await tx.insert(creatorSuggestions).values({
      id: suggestionId,
      creatorId: DEFAULT_CREATOR_ID,
      viewerId: input.viewerId,
      slug,
      name,
      channelUrl,
      platform,
      category,
      reason,
      status: "open",
      totalVotes: 0,
      createdAt,
      updatedAt: createdAt,
    });

    await tx.insert(pointLedger).values({
      id: randomUUID(),
      viewerId: input.viewerId,
      kind: "creator_suggestion_creation",
      amount: -creationCost,
      source,
      externalEventId: null,
      metadata: { suggestionId, slug, channelUrl, cost: creationCost },
      createdAt,
    });
  });

  const created = (await listCreatorSuggestions(input.viewerId)).find((entry) => entry.id === suggestionId);
  if (!created) {
    throw new Error("Falha ao criar indicacao.");
  }
  return created;
}

export async function createAdminCreatorSuggestion(input: {
  viewerId: string;
  name: string;
  channelUrl: string;
  reason?: string | null;
}) {
  const viewer = await withViewerById(input.viewerId);
  if (!viewer) {
    throw new Error("viewer_not_found");
  }

  const name = input.name.trim();
  const channelUrl = input.channelUrl.trim();
  const reason = input.reason?.trim() || null;
  const slug = slugify(name);
  if (!slug || !channelUrl) {
    throw new Error("invalid_creator");
  }

  const suggestionId = randomUUID();
  const createdAt = new Date();
  const db = getDb();

  if (isDemoMode || !db) {
    const store = getDemoStore();
    const duplicate = store.creatorSuggestions.find(
      (entry) => entry.slug === slug || entry.channelUrl.toLowerCase() === channelUrl.toLowerCase(),
    );
    if (duplicate) {
      throw new Error("suggestion_already_exists");
    }

    const created: CreatorSuggestionRecord = {
      id: suggestionId,
      viewerId: input.viewerId,
      slug,
      name,
      channelUrl,
      platform: "youtube",
      category: null,
      reason,
      status: "featured",
      totalVotes: 0,
      createdAt: createdAt.toISOString(),
      updatedAt: createdAt.toISOString(),
    };
    store.creatorSuggestions.unshift(created);
    return buildCreatorSuggestionWithMeta({ suggestion: created, viewer, boosts: [] });
  }

  try {
    const [existing] = await db
      .select()
      .from(creatorSuggestions)
      .where(and(
        eq(creatorSuggestions.creatorId, DEFAULT_CREATOR_ID),
        sql`(${creatorSuggestions.slug} = ${slug} or lower(${creatorSuggestions.channelUrl}) = ${channelUrl.toLowerCase()})`,
      ))
      .limit(1);
    if (existing) {
      throw new Error("suggestion_already_exists");
    }

    const [created] = await db
      .insert(creatorSuggestions)
      .values({
        id: suggestionId,
        creatorId: DEFAULT_CREATOR_ID,
        viewerId: input.viewerId,
        slug,
        name,
        channelUrl,
        platform: "youtube",
        category: null,
        reason,
        status: "featured",
        totalVotes: 0,
        createdAt,
        updatedAt: createdAt,
      })
      .returning();

    if (!created) {
      throw new Error("Falha ao incluir criador.");
    }

    return buildCreatorSuggestionWithMeta({
      suggestion: serializeCreatorSuggestion(created),
      viewer,
      boosts: [],
    });
  } catch (error) {
    if (isMissingCreatorSuggestionSchemaError(error)) {
      const store = getDemoStore();
      const duplicate = store.creatorSuggestions.find(
        (entry) => entry.slug === slug || entry.channelUrl.toLowerCase() === channelUrl.toLowerCase(),
      );
      if (duplicate) {
        throw new Error("suggestion_already_exists");
      }

      const created: CreatorSuggestionRecord = {
        id: suggestionId,
        viewerId: input.viewerId,
        slug,
        name,
        channelUrl,
        platform: "youtube",
        category: null,
        reason,
        status: "featured",
        totalVotes: 0,
        createdAt: createdAt.toISOString(),
        updatedAt: createdAt.toISOString(),
      };
      store.creatorSuggestions.unshift(created);
      return buildCreatorSuggestionWithMeta({ suggestion: created, viewer, boosts: [] });
    }

    throw error;
  }
}

export async function updateAdminCreatorSuggestion(input: {
  suggestionId: string;
  name: string;
  channelUrl: string;
  reason?: string | null;
}) {
  const name = input.name.trim();
  const channelUrl = input.channelUrl.trim();
  const reason = input.reason?.trim() || null;
  const slug = slugify(name);
  if (!slug || !channelUrl) {
    throw new Error("invalid_creator");
  }

  const db = getDb();
  if (isDemoMode || !db) {
    const store = getDemoStore();
    const suggestion = store.creatorSuggestions.find((entry) => entry.id === input.suggestionId);
    if (!suggestion) {
      throw new Error("suggestion_not_found");
    }

    const duplicate = store.creatorSuggestions.find(
      (entry) =>
        entry.id !== input.suggestionId &&
        (entry.slug === slug || entry.channelUrl.toLowerCase() === channelUrl.toLowerCase()),
    );
    if (duplicate) {
      throw new Error("suggestion_already_exists");
    }

    suggestion.name = name;
    suggestion.slug = slug;
    suggestion.channelUrl = channelUrl;
    suggestion.reason = reason;
    suggestion.updatedAt = new Date().toISOString();
    return suggestion;
  }

  try {
    const [existing] = await db
      .select()
      .from(creatorSuggestions)
      .where(and(eq(creatorSuggestions.creatorId, DEFAULT_CREATOR_ID), eq(creatorSuggestions.id, input.suggestionId)))
      .limit(1);
    if (!existing) {
      throw new Error("suggestion_not_found");
    }

    const [duplicate] = await db
      .select({ id: creatorSuggestions.id })
      .from(creatorSuggestions)
      .where(
        and(
          eq(creatorSuggestions.creatorId, DEFAULT_CREATOR_ID),
          sql`(${creatorSuggestions.slug} = ${slug} or lower(${creatorSuggestions.channelUrl}) = ${channelUrl.toLowerCase()})`,
          sql`${creatorSuggestions.id} <> ${input.suggestionId}`,
        ),
      )
      .limit(1);
    if (duplicate) {
      throw new Error("suggestion_already_exists");
    }

    const [updated] = await db
      .update(creatorSuggestions)
      .set({ name, slug, channelUrl, reason, updatedAt: new Date() })
      .where(and(eq(creatorSuggestions.creatorId, DEFAULT_CREATOR_ID), eq(creatorSuggestions.id, input.suggestionId)))
      .returning();
    if (!updated) {
      throw new Error("suggestion_not_found");
    }

    return serializeCreatorSuggestion(updated);
  } catch (error) {
    if (isMissingCreatorSuggestionSchemaError(error)) {
      const store = getDemoStore();
      const suggestion = store.creatorSuggestions.find((entry) => entry.id === input.suggestionId);
      if (!suggestion) {
        throw new Error("suggestion_not_found");
      }

      const duplicate = store.creatorSuggestions.find(
        (entry) =>
          entry.id !== input.suggestionId &&
          (entry.slug === slug || entry.channelUrl.toLowerCase() === channelUrl.toLowerCase()),
      );
      if (duplicate) {
        throw new Error("suggestion_already_exists");
      }

      suggestion.name = name;
      suggestion.slug = slug;
      suggestion.channelUrl = channelUrl;
      suggestion.reason = reason;
      suggestion.updatedAt = new Date().toISOString();
      return suggestion;
    }

    throw error;
  }
}

export async function boostCreatorSuggestion(input: {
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
    const suggestion = store.creatorSuggestions.find((entry) => entry.id === input.suggestionId);
    if (!suggestion) {
      throw new Error("suggestion_not_found");
    }
    if (suggestion.status === "rejected") {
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

    const boost: CreatorSuggestionBoostRecord = {
      id: randomUUID(),
      suggestionId: suggestion.id,
      viewerId: input.viewerId,
      amount: input.amount,
      createdAt: now,
    };
    store.creatorSuggestionBoosts.unshift(boost);

    createLedgerEntry(store, {
      viewerId: input.viewerId,
      kind: "creator_suggestion_boost",
      amount: -input.amount,
      source: input.source,
      externalEventId: null,
      metadata: { suggestionId: suggestion.id },
      createdAt: now,
    });

    return buildCreatorSuggestionWithMeta({
      suggestion,
      viewer: getDemoViewerById(store, suggestion.viewerId),
      boosts: store.creatorSuggestionBoosts.filter(
        (entry) => entry.viewerId === input.viewerId && entry.suggestionId === suggestion.id,
      ),
    });
  }

  await db.transaction(async (tx) => {
    const [suggestion] = await tx
      .select()
      .from(creatorSuggestions)
      .where(and(eq(creatorSuggestions.creatorId, DEFAULT_CREATOR_ID), eq(creatorSuggestions.id, input.suggestionId)))
      .limit(1);
    if (!suggestion) {
      throw new Error("suggestion_not_found");
    }
    if (suggestion.status === "rejected") {
      throw new Error("suggestion_not_open");
    }

    const now = new Date();
    const [debited] = await tx
      .update(viewerBalances)
      .set({
        currentBalance: sql`${viewerBalances.currentBalance} - ${input.amount}`,
        lifetimeSpent: sql`${viewerBalances.lifetimeSpent} + ${input.amount}`,
        lastSyncedAt: now,
      })
      .where(
        and(
          eq(viewerBalances.viewerId, input.viewerId),
          gte(viewerBalances.currentBalance, input.amount),
        ),
      )
      .returning({ viewerId: viewerBalances.viewerId });
    if (!debited) {
      throw new Error("saldo_insuficiente");
    }

    await tx.insert(creatorSuggestionBoosts).values({
      id: randomUUID(),
      creatorId: DEFAULT_CREATOR_ID,
      suggestionId: input.suggestionId,
      viewerId: input.viewerId,
      amount: input.amount,
      createdAt: now,
    });

    await tx
      .update(creatorSuggestions)
      .set({
        totalVotes: sql`${creatorSuggestions.totalVotes} + ${input.amount}`,
        updatedAt: now,
      })
      .where(and(eq(creatorSuggestions.creatorId, DEFAULT_CREATOR_ID), eq(creatorSuggestions.id, input.suggestionId)));

    await tx.insert(pointLedger).values({
      id: randomUUID(),
      viewerId: input.viewerId,
      kind: "creator_suggestion_boost",
      amount: -input.amount,
      source: input.source,
      externalEventId: null,
      metadata: { suggestionId: input.suggestionId },
      createdAt: now,
    });
  });

  const updated = (await listCreatorSuggestions(input.viewerId)).find((entry) => entry.id === input.suggestionId);
  if (!updated) {
    throw new Error("suggestion_not_found");
  }
  return updated;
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

    const [debited] = await tx
      .update(viewerBalances)
      .set({
        currentBalance: sql`${viewerBalances.currentBalance} - ${creationCost}`,
        lifetimeSpent: sql`${viewerBalances.lifetimeSpent} + ${creationCost}`,
        lastSyncedAt: createdAt,
      })
      .where(
        and(
          eq(viewerBalances.viewerId, input.viewerId),
          gte(viewerBalances.currentBalance, creationCost),
        ),
      )
      .returning({ viewerId: viewerBalances.viewerId });
    if (!debited) {
      throw new Error("saldo_insuficiente");
    }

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

    await tx.insert(pointLedger).values({
      id: randomUUID(),
      viewerId: input.viewerId,
      kind: "video_suggestion_creation",
      amount: -creationCost,
      source,
      externalEventId: null,
      metadata: { suggestionId, youtubeVideoId, cost: creationCost },
      createdAt,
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
    const [debited] = await tx
      .update(viewerBalances)
      .set({
        currentBalance: sql`${viewerBalances.currentBalance} - ${input.amount}`,
        lifetimeSpent: sql`${viewerBalances.lifetimeSpent} + ${input.amount}`,
        lastSyncedAt: now,
      })
      .where(
        and(
          eq(viewerBalances.viewerId, input.viewerId),
          gte(viewerBalances.currentBalance, input.amount),
        ),
      )
      .returning({ viewerId: viewerBalances.viewerId });
    if (!debited) {
      throw new Error("saldo_insuficiente");
    }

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

    await tx.insert(pointLedger).values({
      id: randomUUID(),
      viewerId: input.viewerId,
      kind: "video_suggestion_boost",
      amount: -input.amount,
      source: input.source,
      externalEventId: null,
      metadata: { suggestionId: input.suggestionId },
      createdAt: now,
    });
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

    if (input.initializeBalance !== false) await db.insert(viewerBalances).values({
      viewerId: viewer.id,
      currentBalance: 0,
      lifetimeEarned: 0,
      lifetimeSpent: 0,
      lastSyncedAt: new Date(),
    });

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

    const debitedBalances = await tx
      .update(viewerBalances)
      .set({
        currentBalance: sql`${viewerBalances.currentBalance} - ${input.amount}`,
        lifetimeSpent: sql`${viewerBalances.lifetimeSpent} + ${input.amount}`,
        lastSyncedAt: new Date(),
      })
      .where(
        and(
          eq(viewerBalances.viewerId, dashboard.viewer.id),
          gte(viewerBalances.currentBalance, input.amount),
        ),
      )
      .returning({ viewerId: viewerBalances.viewerId });

    if (debitedBalances.length === 0) {
      throw new Error("saldo_insuficiente");
    }

    await tx
      .update(betOptions)
      .set({
        poolAmount: sql`${betOptions.poolAmount} + ${input.amount}`,
      })
      .where(eq(betOptions.id, resolvedOption.id));

    await tx.insert(pointLedger).values({
      id: randomUUID(),
      viewerId: dashboard.viewer.id,
      kind: "bet_debit",
      amount: -input.amount,
      source: input.source,
      externalEventId: null,
      metadata: { betId: input.betId, optionId: resolvedOption.id },
    });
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

export async function runQuoteCommandFromChat(context: CreatorContext, input: {
  action: "create" | "get" | "show";
  viewerExternalId?: string;
  youtubeDisplayName?: string | null;
  youtubeHandle?: string | null;
  quoteText?: string | null;
  quoteId?: number | null;
  displayDurationSeconds?: number | null;
  isModerator?: boolean;
  isBroadcaster?: boolean;
  isAdmin?: boolean;
  source: string;
}) {
  const creatorId = requireCreatorContext(context);
  if (!isDemoMode && !getDb()) throw new Error("database_unavailable");
  if (input.action === "show") requireDefaultCreatorCapability(context);
  if (input.action === "create") {
    if (!input.viewerExternalId?.trim()) {
      throw new Error("viewer_external_id_required");
    }

    if (!input.quoteText?.trim()) {
      throw new Error("quote_text_required");
    }

    const viewer = await ensureViewerFromStreamerbotIdentity({
      viewerExternalId: input.viewerExternalId,
      youtubeDisplayName: input.youtubeDisplayName,
      youtubeHandle: input.youtubeHandle,
      initializeBalance: creatorId === DEFAULT_CREATOR_ID,
    });
    const unifiedViewer = await resolveUnifiedViewerForLinkedChannel(viewer);
    const quote = await createQuoteRecord(context, {
      body: input.quoteText,
      viewer: unifiedViewer,
      source: input.source,
    });

    return {
      action: "create" as const,
      quote,
      viewer: unifiedViewer,
    };
  }

  if (input.action === "show") {
    if (!input.viewerExternalId?.trim()) {
      throw new Error("viewer_external_id_required");
    }

    if (!input.quoteId) {
      throw new Error("quote_id_required");
    }

    const viewer = await ensureViewerFromStreamerbotIdentity({
      viewerExternalId: input.viewerExternalId,
      youtubeDisplayName: input.youtubeDisplayName,
      youtubeHandle: input.youtubeHandle,
    });
    const unifiedViewer = await resolveUnifiedViewerForLinkedChannel(viewer);
    const quote = await getQuoteRecord(context, { quoteId: input.quoteId });
    const request = await requestQuoteOverlay(context, {
      quote,
      viewer: unifiedViewer,
      source: input.source,
      durationSeconds: input.displayDurationSeconds ?? undefined,
    });

    return {
      action: "show" as const,
      quote,
      viewer: unifiedViewer,
      overlay: request.mode === "activated" ? request.overlay : null,
      queued: request.mode === "queued" ? request.queued : null,
    };
  }

  const quote = await getQuoteRecord(context, { quoteId: input.quoteId });
  return {
    action: "get" as const,
    quote,
    viewer: null,
  };
}

export async function showQuoteOverlayForViewer(context: CreatorContext, input: {
  viewerId: string;
  quoteId: number;
  source: string;
  displayDurationSeconds?: number | null;
}) {
  requireCreatorContext(context);
  requireDefaultCreatorCapability(context);
  const viewer = await withViewerById(input.viewerId);
  if (!viewer) {
    throw new Error("Viewer not found.");
  }

  const quote = await getQuoteRecord(context, { quoteId: input.quoteId });
  const request = await requestQuoteOverlay(context, {
    quote,
    viewer,
    source: input.source,
    durationSeconds: input.displayDurationSeconds ?? undefined,
  });

  return {
    quote,
    viewer,
    overlay: request.mode === "activated" ? request.overlay : null,
    queued: request.mode === "queued" ? request.queued : null,
  };
}

export async function runStreamerbotCounterCommand(input: {
  counterKey: string;
  counterLabel?: string | null;
  action: StreamerbotCounterCommandAction;
  scopeType?: StreamerbotCounterScopeType | null;
  scopeKey?: string | null;
  scopeLabel?: string | null;
  amount?: number;
  requestedBy?: string | null;
  source?: string | null;
  occurredAt?: string | null;
  confirmReset?: boolean;
  resetReason?: string | null;
  metadata?: Record<string, unknown> | null;
}): Promise<StreamerbotCounterCommandResult> {
  const counterKey = input.counterKey.trim().toLowerCase();
  const amount = input.amount ?? 1;
  const occurredAt = input.occurredAt ? new Date(input.occurredAt) : new Date();
  const requestedBy = input.requestedBy?.trim() || null;
  const source = input.source?.trim() || "streamerbot_chat";
  const scope = normalizeStreamerbotCounterScope({
    scopeType: input.scopeType,
    scopeKey: input.scopeKey,
    scopeLabel: input.scopeLabel,
  });

  if (Number.isNaN(occurredAt.getTime())) {
    throw new Error("invalid_occurred_at");
  }

  if (input.action === "reset" && !input.confirmReset) {
    throw new Error("reset_confirmation_required");
  }

  const db = getDb();
  if (isDemoMode || !db) {
    const store = getDemoStore();
    const counter = getDemoStreamerbotCounter(store, counterKey, scope);
    const counterLabel = normalizeStreamerbotCounterLabel({
      counterKey,
      counterLabel: input.counterLabel,
      metadata: counter.metadata,
    });
    let appliedAmount: number | undefined;

    if (input.action === "increment") {
      counter.value += amount;
      counter.updatedAt = occurredAt.toISOString();
      appliedAmount = amount;
      counter.metadata = {
        lastAction: "increment",
        lastAmount: appliedAmount,
        requestedBy,
        source,
        counterLabel,
        scopeType: scope.scopeType,
        scopeKey: scope.scopeKey,
        scopeLabel: scope.scopeLabel,
        ...(input.metadata ?? {}),
      };
    } else if (input.action === "decrement") {
      appliedAmount = Math.min(amount, counter.value);
      counter.value = Math.max(0, counter.value - amount);
      counter.updatedAt = occurredAt.toISOString();
      counter.metadata = {
        lastAction: "decrement",
        lastAmount: appliedAmount,
        requestedBy,
        source,
        counterLabel,
        scopeType: scope.scopeType,
        scopeKey: scope.scopeKey,
        scopeLabel: scope.scopeLabel,
        ...(input.metadata ?? {}),
      };
    } else if (input.action === "reset") {
      const previousValue = counter.value;
      counter.value = 0;
      counter.lastResetAt = occurredAt.toISOString();
      counter.updatedAt = occurredAt.toISOString();
      counter.metadata = {
        lastAction: "reset",
        previousValue,
        requestedBy,
        source,
        counterLabel,
        scopeType: scope.scopeType,
        scopeKey: scope.scopeKey,
        scopeLabel: scope.scopeLabel,
        resetReason: input.resetReason ?? null,
        ...(input.metadata ?? {}),
      };
    }

    const nextCounter = structuredClone(counter);
    return {
      mode: "demo",
      action: input.action,
      count: nextCounter.value,
      counter: nextCounter,
      replyMessage: buildStreamerbotCounterReply({
        action: input.action,
        count: nextCounter.value,
        amount: appliedAmount,
        requestedBy,
        counterLabel,
        scopeType: scope.scopeType,
        scopeKey: scope.scopeKey,
        scopeLabel: scope.scopeLabel,
      }),
    };
  }

  if (input.action === "get") {
    const row = await ensureStreamerbotCounterRow(db, counterKey, scope);
    const counter = row ? serializeStreamerbotCounter(row) : buildDefaultStreamerbotCounter(counterKey, scope);
    const counterLabel = normalizeStreamerbotCounterLabel({
      counterKey,
      counterLabel: input.counterLabel,
      metadata: counter.metadata,
    });

    return {
      mode: "database",
      action: "get",
      count: counter.value,
      counter: {
        ...counter,
        metadata: {
          ...counter.metadata,
          counterLabel,
          scopeType: scope.scopeType,
          scopeKey: scope.scopeKey,
          scopeLabel: scope.scopeLabel,
          ...(input.metadata ?? {}),
        },
      },
      replyMessage: buildStreamerbotCounterReply({
        action: "get",
        count: counter.value,
        requestedBy,
        counterLabel,
        scopeType: scope.scopeType,
        scopeKey: scope.scopeKey,
        scopeLabel: scope.scopeLabel,
      }),
    };
  }

  const counter = await db.transaction(async (tx) => {
    const storageKey = buildStreamerbotCounterStorageKey(counterKey, scope);
    const current =
      (await ensureStreamerbotCounterRow(tx, counterKey, scope)) ?? {
        key: storageKey,
        value: 0,
        lastResetAt: null,
        updatedAt: occurredAt,
        metadata: {
          counterKey,
          scopeType: scope.scopeType,
          scopeKey: scope.scopeKey,
          scopeLabel: scope.scopeLabel,
        },
      };
    const counterLabel = normalizeStreamerbotCounterLabel({
      counterKey,
      counterLabel: input.counterLabel,
      metadata: current.metadata as Record<string, unknown>,
    });
    const appliedAmount =
      input.action === "increment"
        ? amount
        : input.action === "decrement"
          ? Math.min(amount, current.value)
          : undefined;
    const nextValue =
      input.action === "increment"
        ? current.value + amount
        : input.action === "decrement"
          ? Math.max(0, current.value - amount)
          : 0;
    const nextLastResetAt = input.action === "reset" ? occurredAt : current.lastResetAt;
    const nextMetadata =
      input.action === "increment"
        ? {
            lastAction: "increment",
            lastAmount: appliedAmount,
            requestedBy,
            source,
            counterKey,
            counterLabel,
            scopeType: scope.scopeType,
            scopeKey: scope.scopeKey,
            scopeLabel: scope.scopeLabel,
            ...(input.metadata ?? {}),
          }
        : input.action === "decrement"
          ? {
              lastAction: "decrement",
              lastAmount: appliedAmount,
              requestedBy,
              source,
              counterKey,
              counterLabel,
              scopeType: scope.scopeType,
              scopeKey: scope.scopeKey,
              scopeLabel: scope.scopeLabel,
              ...(input.metadata ?? {}),
            }
          : {
              lastAction: "reset",
              previousValue: current.value,
              requestedBy,
              source,
              counterKey,
              counterLabel,
              scopeType: scope.scopeType,
              scopeKey: scope.scopeKey,
              scopeLabel: scope.scopeLabel,
              resetReason: input.resetReason ?? null,
              ...(input.metadata ?? {}),
            };

    await tx
      .update(streamerbotCounters)
      .set({
        value: nextValue,
        lastResetAt: nextLastResetAt,
        updatedAt: occurredAt,
        metadata: nextMetadata,
      })
      .where(eq(streamerbotCounters.key, storageKey));

    const [updated] = await tx
      .select()
      .from(streamerbotCounters)
      .where(eq(streamerbotCounters.key, storageKey))
      .limit(1);

    return updated ?? {
      ...current,
      value: nextValue,
      lastResetAt: nextLastResetAt,
      updatedAt: occurredAt,
      metadata: nextMetadata,
    };
  });

  const serializedCounter = serializeStreamerbotCounter(counter);
  const appliedAmount =
    input.action === "increment"
      ? amount
      : input.action === "decrement"
        ? Math.min(
            amount,
            serializedCounter.value +
              (typeof serializedCounter.metadata.lastAmount === "number"
                ? serializedCounter.metadata.lastAmount
                : amount),
          )
        : undefined;

  return {
    mode: "database",
    action: input.action,
    count: serializedCounter.value,
    counter: serializedCounter,
    replyMessage: buildStreamerbotCounterReply({
      action: input.action,
      count: serializedCounter.value,
      amount: appliedAmount,
      requestedBy,
      counterLabel: normalizeStreamerbotCounterLabel({
        counterKey,
        counterLabel: input.counterLabel,
        metadata: serializedCounter.metadata,
      }),
      scopeType: scope.scopeType,
      scopeKey: scope.scopeKey,
      scopeLabel: scope.scopeLabel,
    }),
  };
}

export async function runDeathCounterCommand(input: {
  action: StreamerbotCounterCommandAction;
  scopeType?: StreamerbotCounterScopeType | null;
  scopeKey?: string | null;
  scopeLabel?: string | null;
  amount?: number;
  requestedBy?: string | null;
  source?: string | null;
  occurredAt?: string | null;
  confirmReset?: boolean;
  resetReason?: string | null;
}) {
  const currentGame = await getCurrentGame();
  const occurredAt = input.occurredAt ? new Date(input.occurredAt) : new Date();
  const counterDateKey = buildCounterDateKey(occurredAt);
  const dailyMetadata = { hiddenFromPublic: true, trackingDate: counterDateKey };
  const resolvedScope = currentGame
    ? {
        scopeType: "game" as const,
        scopeKey: slugify(currentGame.name) || String(currentGame.igdbId),
        scopeLabel: currentGame.name,
      }
    : normalizeStreamerbotCounterScope({
        scopeType: input.scopeType,
        scopeKey: input.scopeKey,
        scopeLabel: input.scopeLabel,
      });

  const primaryResult = await runStreamerbotCounterCommand({
    ...input,
    scopeType: resolvedScope.scopeType,
    scopeKey: resolvedScope.scopeKey,
    scopeLabel: resolvedScope.scopeLabel,
    counterKey: DEFAULT_DEATH_COUNTER_KEY,
    counterLabel: DEFAULT_DEATH_COUNTER_LABEL,
  });

  if (input.action === "get") {
    const globalCounter = isGlobalCounterScope(resolvedScope) ? primaryResult : null;
    const dailyCounter = await ensureDailyDeathCounterForDate({
      occurredAt,
      trackingDate: counterDateKey,
      scope: resolvedScope,
    });

    return {
      ...primaryResult,
      replyMessage: buildDeathCountersReply({
        requestedBy: input.requestedBy,
        scopedCount: primaryResult.count,
        scopeType: resolvedScope.scopeType,
        scopeLabel: resolvedScope.scopeLabel,
        globalCount: globalCounter?.count,
        dailyCount: dailyCounter.count,
      }),
    };
  }

  if (input.action === "increment" || input.action === "decrement") {
    if (!isGlobalCounterScope(resolvedScope)) {
      await runStreamerbotCounterCommand({
        ...input,
        scopeType: GLOBAL_COUNTER_SCOPE_TYPE,
        counterKey: DEFAULT_DEATH_COUNTER_KEY,
        counterLabel: DEFAULT_DEATH_COUNTER_LABEL,
      });
    }
    const globalScope = normalizeStreamerbotCounterScope({ scopeType: GLOBAL_COUNTER_SCOPE_TYPE });
    await ensureDailyDeathCounterForDate({ occurredAt, trackingDate: counterDateKey, scope: globalScope });
    if (!isGlobalCounterScope(resolvedScope)) {
      await ensureDailyDeathCounterForDate({ occurredAt, trackingDate: counterDateKey, scope: resolvedScope });
    }

    await runStreamerbotCounterCommand({
      ...input,
      scopeType: GLOBAL_COUNTER_SCOPE_TYPE,
      counterKey: DAILY_DEATH_COUNTER_KEY,
      counterLabel: DAILY_DEATH_COUNTER_LABEL,
      occurredAt: occurredAt.toISOString(),
      metadata: dailyMetadata,
    });
    if (!isGlobalCounterScope(resolvedScope)) {
      await runStreamerbotCounterCommand({
        ...input,
        scopeType: resolvedScope.scopeType,
        scopeKey: resolvedScope.scopeKey,
        scopeLabel: resolvedScope.scopeLabel,
        counterKey: DAILY_DEATH_COUNTER_KEY,
        counterLabel: DAILY_DEATH_COUNTER_LABEL,
        occurredAt: occurredAt.toISOString(),
        metadata: dailyMetadata,
      });
    }
  }

  return primaryResult;
}

export async function setDeathCounterValue(input: {
  counterKey: typeof DEFAULT_DEATH_COUNTER_KEY | typeof DAILY_DEATH_COUNTER_KEY;
  scopeType: StreamerbotCounterScopeType;
  scopeKey?: string | null;
  scopeLabel?: string | null;
  value: number;
  updatedBy?: string | null;
}) {
  const scope = normalizeStreamerbotCounterScope(input);
  const current = await runStreamerbotCounterCommand({
    action: "get",
    counterKey: input.counterKey,
    counterLabel: input.counterKey === DAILY_DEATH_COUNTER_KEY ? DAILY_DEATH_COUNTER_LABEL : DEFAULT_DEATH_COUNTER_LABEL,
    scopeType: scope.scopeType,
    scopeKey: scope.scopeKey,
    scopeLabel: scope.scopeLabel,
  });
  const amount = input.value - current.count;

  if (amount === 0) {
    return current;
  }

  return runStreamerbotCounterCommand({
    action: amount > 0 ? "increment" : "decrement",
    amount: Math.abs(amount),
    counterKey: input.counterKey,
    counterLabel: input.counterKey === DAILY_DEATH_COUNTER_KEY ? DAILY_DEATH_COUNTER_LABEL : DEFAULT_DEATH_COUNTER_LABEL,
    scopeType: scope.scopeType,
    scopeKey: scope.scopeKey,
    scopeLabel: scope.scopeLabel,
    source: "admin",
    metadata:
      input.counterKey === DAILY_DEATH_COUNTER_KEY
        ? { hiddenFromPublic: true, trackingDate: buildCounterDateKey(new Date()), updatedBy: input.updatedBy ?? null }
        : { updatedBy: input.updatedBy ?? null },
  });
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
      await tx
        .insert(viewerBalances)
        .values({
          viewerId: houseViewer.id,
          currentBalance: 0,
          lifetimeEarned: 0,
          lifetimeSpent: 0,
          lastSyncedAt: new Date(),
        })
        .onConflictDoNothing();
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

        await tx
          .update(viewerBalances)
          .set({
            currentBalance: sql`${viewerBalances.currentBalance} + ${entry.amount}`,
            lastSyncedAt: settledAt,
          })
          .where(eq(viewerBalances.viewerId, entry.viewerId));

        await tx.insert(pointLedger).values({
          id: randomUUID(),
          viewerId: entry.viewerId,
          kind: "bet_refund",
          amount: entry.amount,
          source: "admin",
          externalEventId: null,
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
        await tx
          .update(viewerBalances)
          .set({
            currentBalance: sql`${viewerBalances.currentBalance} + ${payout}`,
            lifetimeEarned: sql`${viewerBalances.lifetimeEarned} + ${payout}`,
            lastSyncedAt: settledAt,
          })
          .where(eq(viewerBalances.viewerId, entry.viewerId));

        await tx.insert(pointLedger).values({
          id: randomUUID(),
          viewerId: entry.viewerId,
          kind: "bet_payout",
          amount: payout,
          source: "admin",
          externalEventId: null,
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

      await tx
        .update(viewerBalances)
        .set({
          currentBalance: sql`${viewerBalances.currentBalance} + ${entry.amount}`,
          lastSyncedAt: refundedAt,
        })
        .where(eq(viewerBalances.viewerId, entry.viewerId));

      await tx.insert(pointLedger).values({
        id: randomUUID(),
        viewerId: entry.viewerId,
        kind: "bet_refund",
        amount: entry.amount,
        source: "admin",
        externalEventId: null,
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

    const [debited] = await tx
      .update(viewerBalances)
      .set({
        currentBalance: sql`${viewerBalances.currentBalance} - ${item.cost}`,
        lifetimeSpent: sql`${viewerBalances.lifetimeSpent} + ${item.cost}`,
        lastSyncedAt: new Date(),
      })
      .where(
        and(
          eq(viewerBalances.viewerId, dashboard.viewer.id),
          gte(viewerBalances.currentBalance, item.cost),
        ),
      )
      .returning({ viewerId: viewerBalances.viewerId });

    if (!debited) {
      throw new Error("saldo_insuficiente");
    }

    await tx.insert(pointLedger).values({
      id: randomUUID(),
      viewerId: dashboard.viewer.id,
      kind: "redemption_debit",
      amount: -item.cost,
      source,
      externalEventId: null,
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

export async function upsertCatalogItem(input: CatalogItemRecord) {
  const db = getDb();
  if (isDemoMode || !db) {
    const store = getDemoStore();
    const existingIndex = store.catalog.findIndex((entry) => entry.id === input.id);
    if (existingIndex >= 0) {
      store.catalog[existingIndex] = input;
    } else {
      store.catalog.unshift(input);
    }
    return input;
  }

  await db
    .insert(catalogItems)
    .values({
      ...input,
      type: input.type,
      streamerbotArgsTemplate: input.streamerbotArgsTemplate,
    })
    .onConflictDoUpdate({
      target: catalogItems.id,
      set: {
        slug: input.slug,
        name: input.name,
        description: input.description,
        type: input.type,
        cost: input.cost,
        isActive: input.isActive,
        globalCooldownSeconds: input.globalCooldownSeconds,
        viewerCooldownSeconds: input.viewerCooldownSeconds,
        stock: input.stock,
        previewImageUrl: input.previewImageUrl,
        accentColor: input.accentColor,
        isFeatured: input.isFeatured,
        streamerbotActionRef: input.streamerbotActionRef,
        streamerbotArgsTemplate: input.streamerbotArgsTemplate,
      },
    });
  return input;
}

export async function createCatalogItemFromInput(
  input: Omit<CatalogItemRecord, "id" | "slug"> & { slug?: string },
) {
  const item: CatalogItemRecord = {
    id: randomUUID(),
    slug: input.slug ?? slugify(input.name),
    ...input,
  };
  return upsertCatalogItem(item);
}

export async function upsertProductRecommendation(input: ProductRecommendationRecord) {
  const db = getDb();

  if (isDemoMode || !db) {
    const store = getDemoStore();
    const existingIndex = store.productRecommendations.findIndex((entry) => entry.id === input.id);
    if (existingIndex >= 0) {
      store.productRecommendations[existingIndex] = input;
    } else {
      store.productRecommendations.unshift(input);
    }
    return input;
  }

  try {
    const [saved] = await db
      .insert(productRecommendations)
      .values({
        creatorId: DEFAULT_CREATOR_ID,
        id: input.id,
        slug: input.slug,
        name: input.name,
        category: input.category,
        context: input.context,
        imageUrl: input.imageUrl,
        href: input.href,
        storeLabel: input.storeLabel,
        linkKind: input.linkKind,
        moderationStatus: input.moderationStatus,
        isActive: input.isActive,
        sortOrder: input.sortOrder,
        createdAt: new Date(input.createdAt),
        updatedAt: new Date(input.updatedAt),
      })
      .onConflictDoUpdate({
        target: productRecommendations.id,
        setWhere: eq(productRecommendations.creatorId, DEFAULT_CREATOR_ID),
        set: {
          slug: input.slug,
          name: input.name,
          category: input.category,
          context: input.context,
          imageUrl: input.imageUrl,
          href: input.href,
          storeLabel: input.storeLabel,
          linkKind: input.linkKind,
          moderationStatus: input.moderationStatus,
          isActive: input.isActive,
          sortOrder: input.sortOrder,
          updatedAt: new Date(input.updatedAt),
        },
      }).returning({ id: productRecommendations.id });
    if (!saved) throw new Error("recommendation_not_found");
  } catch (error) {
    if (isMissingProductRecommendationSchemaError(error)) {
      const store = getDemoStore();
      const existingIndex = store.productRecommendations.findIndex((entry) => entry.id === input.id);
      if (existingIndex >= 0) {
        store.productRecommendations[existingIndex] = input;
      } else {
        store.productRecommendations.unshift(input);
      }
      return input;
    }

    throw error;
  }

  return input;
}

export async function createProductRecommendationFromInput(
  input: Omit<
    ProductRecommendationRecord,
    "id" | "slug" | "createdAt" | "updatedAt" | "moderationStatus"
  > & {
    slug?: string;
    moderationStatus?: ProductRecommendationRecord["moderationStatus"];
  },
) {
  const now = new Date().toISOString();
  const item: ProductRecommendationRecord = {
    id: randomUUID(),
    slug: input.slug ?? slugify(input.name),
    name: input.name.trim(),
    category: input.category,
    context: input.context.trim(),
    imageUrl: input.imageUrl.trim(),
    href: input.href.trim(),
    storeLabel: input.storeLabel.trim(),
    linkKind: input.linkKind,
    moderationStatus: input.moderationStatus ?? "approved",
    isActive: input.isActive,
    sortOrder: input.sortOrder,
    createdAt: now,
    updatedAt: now,
  };

  if (!item.slug) {
    throw new Error("invalid_slug");
  }

  const existing = await listAdminProductRecommendations();
  if (existing.some((entry) => entry.slug === item.slug)) {
    throw new Error("recommendation_slug_exists");
  }

  return upsertProductRecommendation(item);
}

export async function createProductRecommendationSubmission(
  input: Pick<
    ProductRecommendationRecord,
    "name" | "category" | "context" | "imageUrl" | "href" | "storeLabel"
  >,
) {
  const baseSlug = slugify(input.name);
  if (!baseSlug) {
    throw new Error("invalid_slug");
  }

  return createProductRecommendationFromInput({
    ...input,
    slug: `${baseSlug}-${shortCode(6).toLowerCase()}`,
    linkKind: "external",
    moderationStatus: "pending",
    isActive: false,
    sortOrder: 0,
  });
}

export async function updateProductRecommendationStatus(input: {
  recommendationId: string;
  isActive?: boolean;
  category?: ProductRecommendationRecord["category"];
  moderationStatus?: ProductRecommendationRecord["moderationStatus"];
}) {
  const db = getDb();
  const updatedAt = new Date();

  if (isDemoMode || !db) {
    const store = getDemoStore();
    const recommendation = store.productRecommendations.find((entry) => entry.id === input.recommendationId);
    if (!recommendation) {
      throw new Error("recommendation_not_found");
    }

    if (input.isActive !== undefined) {
      recommendation.isActive = input.isActive;
    }
    if (input.category !== undefined) {
      recommendation.category = input.category;
    }
    if (input.moderationStatus !== undefined) {
      recommendation.moderationStatus = input.moderationStatus;
      if (input.moderationStatus === "approved" && input.isActive === undefined) {
        recommendation.isActive = true;
      } else if (input.moderationStatus === "rejected") {
        recommendation.isActive = false;
      }
    }
    recommendation.updatedAt = updatedAt.toISOString();
    return recommendation;
  }

  try {
    const changes: Partial<typeof productRecommendations.$inferInsert> = {
      updatedAt,
    };
    if (input.isActive !== undefined) {
      changes.isActive = input.isActive;
    }
    if (input.category !== undefined) {
      changes.category = input.category;
    }
    if (input.moderationStatus !== undefined) {
      changes.moderationStatus = input.moderationStatus;
      if (input.moderationStatus === "approved" && input.isActive === undefined) {
        changes.isActive = true;
      } else if (input.moderationStatus === "rejected") {
        changes.isActive = false;
      }
    }

    const [updated] = await db
      .update(productRecommendations)
      .set(changes)
      .where(and(eq(productRecommendations.creatorId, DEFAULT_CREATOR_ID), eq(productRecommendations.id, input.recommendationId)))
      .returning();

    if (!updated) {
      throw new Error("recommendation_not_found");
    }

    return serializeProductRecommendation(updated);
  } catch (error) {
    if (isMissingProductRecommendationSchemaError(error)) {
      const store = getDemoStore();
      const recommendation = store.productRecommendations.find((entry) => entry.id === input.recommendationId);
      if (!recommendation) {
        throw new Error("recommendation_not_found");
      }

      if (input.isActive !== undefined) {
        recommendation.isActive = input.isActive;
      }
      if (input.category !== undefined) {
        recommendation.category = input.category;
      }
      if (input.moderationStatus !== undefined) {
        recommendation.moderationStatus = input.moderationStatus;
        if (input.moderationStatus === "approved" && input.isActive === undefined) {
          recommendation.isActive = true;
        } else if (input.moderationStatus === "rejected") {
          recommendation.isActive = false;
        }
      }
      recommendation.updatedAt = updatedAt.toISOString();
      return recommendation;
    }

    throw error;
  }
}

export async function deleteProductRecommendation(recommendationId: string) {
  const db = getDb();

  if (isDemoMode || !db) {
    const store = getDemoStore();
    const recommendationIndex = store.productRecommendations.findIndex(
      (entry) => entry.id === recommendationId,
    );
    if (recommendationIndex < 0) {
      throw new Error("recommendation_not_found");
    }

    const [deleted] = store.productRecommendations.splice(recommendationIndex, 1);
    if (!deleted) {
      throw new Error("recommendation_not_found");
    }

    return deleted;
  }

  try {
    const [deleted] = await db
      .delete(productRecommendations)
      .where(and(eq(productRecommendations.creatorId, DEFAULT_CREATOR_ID), eq(productRecommendations.id, recommendationId)))
      .returning();

    if (!deleted) {
      throw new Error("recommendation_not_found");
    }

    return serializeProductRecommendation(deleted);
  } catch (error) {
    if (isMissingProductRecommendationSchemaError(error)) {
      const store = getDemoStore();
      const recommendationIndex = store.productRecommendations.findIndex(
        (entry) => entry.id === recommendationId,
      );
      if (recommendationIndex < 0) {
        throw new Error("recommendation_not_found");
      }

      const [deleted] = store.productRecommendations.splice(recommendationIndex, 1);
      if (!deleted) {
        throw new Error("recommendation_not_found");
      }

      return deleted;
    }

    throw error;
  }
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

export async function listAdminLiveLikeGoals(): Promise<LiveLikeGoalAdminRecord[]> {
  const db = getDb();
  if (isDemoMode || !db) {
    const store = getDemoStore();
    return store.liveLikeGoals
      .map((goal) => buildLiveLikeGoalAdminRecord(goal, store.liveLikeGoalRewards))
      .sort((a, b) => a.targetLikeCount - b.targetLikeCount);
  }

  const [goalRows, rewardRows] = await Promise.all([
    db.select().from(liveLikeGoals).orderBy(liveLikeGoals.targetLikeCount),
    db.select().from(liveLikeGoalRewards).orderBy(desc(liveLikeGoalRewards.paidAt)),
  ]);
  const rewards = rewardRows.map(serializeLiveLikeGoalReward);
  return goalRows.map((goal) => buildLiveLikeGoalAdminRecord(serializeLiveLikeGoal(goal), rewards));
}

export async function getLiveLikeGoalOverlayState(): Promise<LiveLikeGoalOverlayStateRecord> {
  const db = getDb();
  if (isDemoMode || !db) {
    const store = getDemoStore();
    const latestEvent =
      store.streamerbotEvents
        .filter((entry) => entry.eventType === "like_count_update")
        .sort((left, right) => new Date(right.occurredAt).getTime() - new Date(left.occurredAt).getTime())[0] ??
      null;

    return buildLiveLikeGoalOverlayState(store.liveLikeGoals, latestEvent);
  }

  const [goalRows, latestEventRows] = await Promise.all([
    db.select().from(liveLikeGoals).where(eq(liveLikeGoals.isActive, true)).orderBy(liveLikeGoals.targetLikeCount),
    db
      .select()
      .from(streamerbotEventLog)
      .where(eq(streamerbotEventLog.eventType, "like_count_update"))
      .orderBy(desc(streamerbotEventLog.occurredAt))
      .limit(1),
  ]);
  const latestEvent = latestEventRows[0]
    ? {
        occurredAt: latestEventRows[0].occurredAt.toISOString(),
        payload: asRecord(latestEventRows[0].payload),
      }
    : null;

  return buildLiveLikeGoalOverlayState(goalRows.map(serializeLiveLikeGoal), latestEvent);
}

export async function listRecentSubscriberAlerts({
  limit = 20,
  since = new Date(Date.now() - 2 * 60 * 1000),
}: {
  limit?: number;
  since?: Date;
} = {}): Promise<SubscriberAlertRecord[]> {
  const safeLimit = Math.min(Math.max(Math.floor(limit), 1), 50);
  const db = getDb();

  if (isDemoMode || !db) {
    const store = getDemoStore();
    return store.streamerbotEvents
      .filter(
        (entry) =>
          entry.eventType === "channel_subscription" &&
          new Date(entry.occurredAt).getTime() >= since.getTime(),
      )
      .sort((left, right) => new Date(right.occurredAt).getTime() - new Date(left.occurredAt).getTime())
      .slice(0, safeLimit)
      .reverse()
      .map((entry) => {
        const viewerExternalId =
          typeof entry.payload.viewerExternalId === "string" ? entry.payload.viewerExternalId : null;
        const viewer = viewerExternalId
          ? store.viewers.find((candidate) => candidate.youtubeChannelId === viewerExternalId)
          : null;

        return buildSubscriberAlert({
          eventId: entry.eventId,
          viewerExternalId,
          payload: entry.payload,
          occurredAt: entry.occurredAt,
          viewer,
        });
      });
  }

  const eventRows = await db
    .select()
    .from(streamerbotEventLog)
    .where(
      and(
        eq(streamerbotEventLog.eventType, "channel_subscription"),
        gte(streamerbotEventLog.occurredAt, since),
      ),
    )
    .orderBy(desc(streamerbotEventLog.occurredAt))
    .limit(safeLimit);

  const viewerExternalIds = [
    ...new Set(
      eventRows
        .map((entry) => entry.viewerExternalId)
        .filter((value): value is string => Boolean(value)),
    ),
  ];
  const viewerRows =
    viewerExternalIds.length > 0
      ? await db
          .select()
          .from(users)
          .where(inArray(users.youtubeChannelId, viewerExternalIds))
      : [];
  const viewersByChannelId = new Map(
    viewerRows.map((viewer) => [viewer.youtubeChannelId, serializeViewer(viewer)]),
  );

  return eventRows
    .reverse()
    .map((entry) =>
      buildSubscriberAlert({
        eventId: entry.eventId,
        viewerExternalId: entry.viewerExternalId,
        payload: asRecord(entry.payload),
        occurredAt: entry.occurredAt.toISOString(),
        viewer: entry.viewerExternalId ? viewersByChannelId.get(entry.viewerExternalId) : null,
      }),
    );
}

export async function createLiveLikeGoal(input: {
  label?: string | null;
  targetLikeCount: number;
  rewardAmount: number;
  isActive?: boolean;
}) {
  const now = new Date().toISOString();
  const goal: LiveLikeGoalRecord = {
    id: randomUUID(),
    label: input.label?.trim() || null,
    targetLikeCount: input.targetLikeCount,
    rewardAmount: input.rewardAmount,
    isActive: input.isActive ?? true,
    createdAt: now,
    updatedAt: now,
  };

  const db = getDb();
  if (isDemoMode || !db) {
    getDemoStore().liveLikeGoals.push(goal);
    return goal;
  }

  await db.insert(liveLikeGoals).values({
    id: goal.id,
    label: goal.label,
    targetLikeCount: goal.targetLikeCount,
    rewardAmount: goal.rewardAmount,
    isActive: goal.isActive,
    createdAt: new Date(goal.createdAt),
    updatedAt: new Date(goal.updatedAt),
  });
  return goal;
}

export async function updateLiveLikeGoal(
  goalId: string,
  input: {
    label?: string | null;
    targetLikeCount: number;
    rewardAmount: number;
    isActive?: boolean;
  },
) {
  const updatedAt = new Date().toISOString();
  const db = getDb();
  if (isDemoMode || !db) {
    const goal = getDemoStore().liveLikeGoals.find((entry) => entry.id === goalId);
    if (!goal) {
      throw new Error("like_goal_not_found");
    }
    goal.label = input.label?.trim() || null;
    goal.targetLikeCount = input.targetLikeCount;
    goal.rewardAmount = input.rewardAmount;
    goal.isActive = input.isActive ?? true;
    goal.updatedAt = updatedAt;
    return goal;
  }

  const [updated] = await db
    .update(liveLikeGoals)
    .set({
      label: input.label?.trim() || null,
      targetLikeCount: input.targetLikeCount,
      rewardAmount: input.rewardAmount,
      isActive: input.isActive ?? true,
      updatedAt: new Date(updatedAt),
    })
    .where(eq(liveLikeGoals.id, goalId))
    .returning();
  if (!updated) {
    throw new Error("like_goal_not_found");
  }
  return serializeLiveLikeGoal(updated);
}

export async function deleteLiveLikeGoal(goalId: string) {
  const db = getDb();
  if (isDemoMode || !db) {
    const store = getDemoStore();
    const index = store.liveLikeGoals.findIndex((entry) => entry.id === goalId);
    if (index < 0) {
      throw new Error("like_goal_not_found");
    }
    const [deleted] = store.liveLikeGoals.splice(index, 1);
    store.liveLikeGoalRewards = store.liveLikeGoalRewards.filter((entry) => entry.goalId !== goalId);
    return deleted;
  }

  await db.delete(liveLikeGoalRewards).where(eq(liveLikeGoalRewards.goalId, goalId));
  const [deleted] = await db.delete(liveLikeGoals).where(eq(liveLikeGoals.id, goalId)).returning();
  if (!deleted) {
    throw new Error("like_goal_not_found");
  }
  return serializeLiveLikeGoal(deleted);
}

function getDemoPresentViewerIds(store: DemoStore, occurredAt: string, broadcastId: string) {
  const occurredTime = new Date(occurredAt).getTime();
  const present = store.ledger
    .filter(
      (entry) =>
        entry.kind === "presence_tick" &&
        readStringFromPayload(entry.metadata, "broadcastId") === broadcastId &&
        new Date(entry.createdAt).getTime() <= occurredTime,
    )
    .map((entry) => entry.viewerId);

  return [...new Set(present)].filter((viewerId) => {
    const viewer = store.viewers.find((entry) => entry.id === viewerId);
    return viewer && !viewer.excludeFromRanking;
  });
}

async function getDatabasePresentViewerIds(occurredAt: string, broadcastId: string) {
  const db = getDb();
  if (!db) {
    return [];
  }
  const occurred = new Date(occurredAt);
  const rows = await db
    .select({
      viewerId: pointLedger.viewerId,
      excludeFromRanking: users.excludeFromRanking,
    })
    .from(pointLedger)
    .innerJoin(users, eq(pointLedger.viewerId, users.id))
    .where(
      and(
        eq(pointLedger.kind, "presence_tick"),
        sql`${pointLedger.metadata}->>'broadcastId' = ${broadcastId}`,
        lt(pointLedger.createdAt, occurred),
        eq(users.excludeFromRanking, false),
      ),
    );
  return [...new Set(rows.map((entry) => entry.viewerId))];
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

  const updated = await db
    .update(viewerBalances)
    .set({
      currentBalance: sql`${viewerBalances.currentBalance} + ${amount}`,
      lifetimeEarned: amount > 0 ? sql`${viewerBalances.lifetimeEarned} + ${amount}` : viewerBalances.lifetimeEarned,
      lifetimeSpent: amount < 0 ? sql`${viewerBalances.lifetimeSpent} + ${Math.abs(amount)}` : viewerBalances.lifetimeSpent,
      lastSyncedAt: new Date(),
    })
    .where(eq(viewerBalances.viewerId, viewerId))
    .returning({ viewerId: viewerBalances.viewerId });

  if (updated.length === 0) {
    await db.insert(viewerBalances).values({
      viewerId,
      currentBalance: amount,
      lifetimeEarned: amount > 0 ? amount : 0,
      lifetimeSpent: amount < 0 ? Math.abs(amount) : 0,
    });
  }

  await db.insert(pointLedger).values({
    id: randomUUID(),
    viewerId,
    kind,
    amount,
    source,
    externalEventId: null,
    metadata: { reason },
  });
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

export async function ingestStreamerbotEvent(input: {
  eventId: string;
  eventType: "presence_tick" | "chat_bonus" | "manual_adjustment" | "channel_subscription" | "like_count_update";
  viewerExternalId?: string;
  youtubeDisplayName?: string;
  youtubeHandle?: string;
  amount?: number;
  balance?: number;
  occurredAt: string;
  payload: Record<string, unknown>;
}) {
  const youtubeHandle = normalizeYoutubeHandle(input.youtubeHandle);
  const db = getDb();
  if (isDemoMode || !db) {
    const store = getDemoStore();
    const eventLogPayload = buildStreamerbotEventLogPayload(input);

    if (
      store.streamerbotEvents.some((entry) => entry.eventId === input.eventId) ||
      store.ledger.some((entry) => entry.externalEventId === input.eventId)
    ) {
      return {
        mode: "demo" as const,
        deduped: true,
        eventLogInserted: false,
        viewerCreated: false,
        balanceUpdated: false,
        ledgerInserted: false,
        linkMatched: false,
      };
    }

    store.streamerbotEvents.unshift({
      eventId: input.eventId,
      eventType: input.eventType,
      balance: input.balance ?? null,
      payload: {
        ...eventLogPayload,
        ...(input.viewerExternalId ? { viewerExternalId: input.viewerExternalId } : {}),
        ...(input.youtubeDisplayName ? { youtubeDisplayName: input.youtubeDisplayName } : {}),
        ...(youtubeHandle ? { youtubeHandle } : {}),
      },
      occurredAt: input.occurredAt,
    });

    if (input.eventType === "like_count_update") {
      const likeCount = readLikeCountFromStreamerbotEvent({
        balance: input.balance,
        payload: eventLogPayload,
      });
      const broadcastId = readStringFromPayload(eventLogPayload, "broadcastId") ?? "demo_live";
      const eligibleGoals = store.liveLikeGoals.filter(
        (goal) =>
          goal.isActive &&
          goal.targetLikeCount <= likeCount &&
          !store.liveLikeGoalRewards.some(
            (reward) => reward.goalId === goal.id && reward.broadcastId === broadcastId,
          ),
      );
      const presentViewerIds = getDemoPresentViewerIds(store, input.occurredAt, broadcastId);
      for (const goal of eligibleGoals) {
        for (const viewerId of presentViewerIds) {
          const balance = getBalance(store, viewerId);
          balance.currentBalance += goal.rewardAmount;
          balance.lifetimeEarned += goal.rewardAmount;
          balance.lastSyncedAt = new Date().toISOString();
          createLedgerEntry(store, {
            viewerId,
            kind: "like_goal_reward",
            amount: goal.rewardAmount,
            source: "like_goal_reward",
            externalEventId: `${input.eventId}:${goal.id}:${viewerId}`,
            metadata: {
              goalId: goal.id,
              broadcastId,
              likeCount,
              targetLikeCount: goal.targetLikeCount,
              presenceCriterion: LIKE_GOAL_PRESENCE_CRITERION,
            },
            createdAt: input.occurredAt,
          });
        }
        store.liveLikeGoalRewards.unshift({
          id: randomUUID(),
          goalId: goal.id,
          broadcastId,
          likeCount,
          rewardAmount: goal.rewardAmount,
          rewardedViewerCount: presentViewerIds.length,
          totalAmount: presentViewerIds.length * goal.rewardAmount,
          paidAt: input.occurredAt,
        });
      }
      return {
        mode: "demo" as const,
        deduped: false,
        eventLogInserted: false,
        viewerCreated: false,
        balanceUpdated: eligibleGoals.length > 0 && presentViewerIds.length > 0,
        ledgerInserted: eligibleGoals.length > 0 && presentViewerIds.length > 0,
        linkMatched: false,
        likeGoalsPaid: eligibleGoals.length,
        rewardedViewerCount: presentViewerIds.length,
      };
    }

    const viewer = store.viewers.find((entry) => entry.youtubeChannelId === input.viewerExternalId);
    const eventAmount =
      input.eventType === "channel_subscription"
        ? CHANNEL_SUBSCRIPTION_REWARD_AMOUNT
        : input.amount;
    if (!viewer || typeof eventAmount !== "number") {
      return {
        mode: "demo" as const,
        deduped: false,
        eventLogInserted: false,
        viewerCreated: false,
        balanceUpdated: false,
        ledgerInserted: false,
        linkMatched: false,
        ignoredReason: !viewer ? "viewer_not_found" : "missing_amount",
      };
    }

    if (input.youtubeDisplayName && viewer.youtubeDisplayName !== input.youtubeDisplayName) {
      viewer.youtubeDisplayName = input.youtubeDisplayName;
    }
    if (youtubeHandle && viewer.youtubeHandle !== youtubeHandle) {
      viewer.youtubeHandle = youtubeHandle;
    }

    const creditedViewer = await resolveUnifiedViewerForLinkedChannel(viewer);
    if (
      input.eventType === "channel_subscription" &&
      store.ledger.some(
        (entry) => entry.viewerId === creditedViewer.id && entry.kind === "channel_subscription",
      )
    ) {
      return {
        mode: "demo" as const,
        deduped: false,
        eventLogInserted: false,
        viewerCreated: false,
        balanceUpdated: false,
        ledgerInserted: false,
        linkMatched: false,
        viewerId: creditedViewer.id,
        ignoredReason: "subscription_already_rewarded",
      };
    }
    const balance = getBalance(store, creditedViewer.id);
    balance.currentBalance += eventAmount;
    if (eventAmount > 0) {
      balance.lifetimeEarned += eventAmount;
    } else {
      balance.lifetimeSpent += Math.abs(eventAmount);
    }
    balance.lastSyncedAt = new Date().toISOString();

    createLedgerEntry(store, {
      viewerId: creditedViewer.id,
      kind:
        input.eventType === "presence_tick"
          ? "presence_tick"
          : input.eventType === "chat_bonus"
            ? "chat_bonus"
            : input.eventType === "channel_subscription"
              ? "channel_subscription"
              : "manual_adjustment",
      amount: eventAmount,
      source: input.eventType === "channel_subscription" ? "channel_subscription" : "streamerbot",
      externalEventId: input.eventId,
      metadata: input.payload,
      createdAt: input.occurredAt,
    });

    return {
      mode: "demo" as const,
      deduped: false,
      eventLogInserted: false,
      viewerCreated: false,
      balanceUpdated: true,
      ledgerInserted: true,
      linkMatched: false,
      viewerId: creditedViewer.id,
    };
  }

  if (eventRequiresActiveLivestream(input.eventType)) {
    try {
      await requireActiveLivestream({
        explicitState: parseExplicitLivestreamState(input.payload),
        failureError: "livestream_not_live",
      });
    } catch {
      return {
        mode: "database" as const,
        deduped: false,
        eventLogInserted: false,
        viewerCreated: false,
        balanceUpdated: false,
        ledgerInserted: false,
        linkMatched: false,
        ignoredReason: "livestream_not_live",
      };
    }
  }

  const [existing] = await db
    .select()
    .from(streamerbotEventLog)
    .where(eq(streamerbotEventLog.eventId, input.eventId))
    .limit(1);
  if (existing) {
    return {
      mode: "database" as const,
      deduped: true,
      eventLogInserted: false,
      viewerCreated: false,
      balanceUpdated: false,
      ledgerInserted: false,
      linkMatched: false,
    };
  }

  const eventLogPayload = buildStreamerbotEventLogPayload(input);

  await db.insert(streamerbotEventLog).values({
    id: randomUUID(),
    eventId: input.eventId,
    eventType: input.eventType,
    viewerExternalId: input.viewerExternalId ?? null,
    payload: eventLogPayload,
    occurredAt: new Date(input.occurredAt),
    signatureValid: true,
  });

  if (input.eventType === "like_count_update") {
    const likeCount = readLikeCountFromStreamerbotEvent({
      balance: input.balance,
      payload: eventLogPayload,
    });
    const broadcastId = readStringFromPayload(eventLogPayload, "broadcastId") ?? "current_live";
    const [goalRows, rewardRows, presentViewerIds] = await Promise.all([
      db.select().from(liveLikeGoals).where(eq(liveLikeGoals.isActive, true)),
      db.select().from(liveLikeGoalRewards).where(eq(liveLikeGoalRewards.broadcastId, broadcastId)),
      getDatabasePresentViewerIds(input.occurredAt, broadcastId),
    ]);
    const paidGoalIds = new Set(rewardRows.map((entry) => entry.goalId));
    const eligibleGoals = goalRows
      .map(serializeLiveLikeGoal)
      .filter((goal) => goal.targetLikeCount <= likeCount && !paidGoalIds.has(goal.id));

    await db.transaction(async (tx) => {
      for (const goal of eligibleGoals) {
        const [reward] = await tx
          .insert(liveLikeGoalRewards)
          .values({
            id: randomUUID(),
            goalId: goal.id,
            broadcastId,
            likeCount,
            rewardAmount: goal.rewardAmount,
            rewardedViewerCount: presentViewerIds.length,
            totalAmount: presentViewerIds.length * goal.rewardAmount,
            paidAt: new Date(input.occurredAt),
          })
          .onConflictDoNothing({
            target: [liveLikeGoalRewards.goalId, liveLikeGoalRewards.broadcastId],
          })
          .returning();

        if (!reward) {
          continue;
        }

        for (const viewerId of presentViewerIds) {
          await tx
            .update(viewerBalances)
            .set({
              currentBalance: sql`${viewerBalances.currentBalance} + ${goal.rewardAmount}`,
              lifetimeEarned: sql`${viewerBalances.lifetimeEarned} + ${goal.rewardAmount}`,
              lastSyncedAt: new Date(),
            })
            .where(eq(viewerBalances.viewerId, viewerId));
          await tx.insert(pointLedger).values({
            id: randomUUID(),
            viewerId,
            kind: "like_goal_reward",
            amount: goal.rewardAmount,
            source: "like_goal_reward",
            externalEventId: `${input.eventId}:${goal.id}:${viewerId}`.slice(0, 128),
            metadata: {
              goalId: goal.id,
              broadcastId,
              likeCount,
              targetLikeCount: goal.targetLikeCount,
              presenceCriterion: LIKE_GOAL_PRESENCE_CRITERION,
            },
            createdAt: new Date(input.occurredAt),
          });
        }
      }
    });

    return {
      mode: "database" as const,
      deduped: false,
      eventLogInserted: true,
      viewerCreated: false,
      balanceUpdated: eligibleGoals.length > 0 && presentViewerIds.length > 0,
      ledgerInserted: eligibleGoals.length > 0 && presentViewerIds.length > 0,
      linkMatched: false,
      likeGoalsPaid: eligibleGoals.length,
      rewardedViewerCount: presentViewerIds.length,
    };
  }

  const eventAmount =
    input.eventType === "channel_subscription"
      ? CHANNEL_SUBSCRIPTION_REWARD_AMOUNT
      : input.amount;

  if (typeof eventAmount === "number" && input.viewerExternalId) {
    let viewerCreated = false;
    let [viewer] = await db
      .select()
      .from(users)
      .where(eq(users.youtubeChannelId, input.viewerExternalId))
      .limit(1);

    if (!viewer) {
      const newId = randomUUID();
      await db.insert(users).values({
        id: newId,
        googleUserId: null,
        email: null,
        youtubeChannelId: input.viewerExternalId,
        youtubeDisplayName: input.youtubeDisplayName ?? input.viewerExternalId,
        youtubeHandle,
        avatarUrl: null,
        isLinked: false,
        excludeFromRanking: false,
      });
      await db.insert(viewerBalances).values({
        viewerId: newId,
        currentBalance: 0,
        lifetimeEarned: 0,
        lifetimeSpent: 0,
      });
      viewerCreated = true;
      [viewer] = await db.select().from(users).where(eq(users.id, newId)).limit(1);
    } else {
      const shouldUpdateDisplayName = Boolean(
        input.youtubeDisplayName && viewer.youtubeDisplayName !== input.youtubeDisplayName,
      );
      const shouldUpdateHandle = Boolean(youtubeHandle && viewer.youtubeHandle !== youtubeHandle);
      if (!shouldUpdateDisplayName && !shouldUpdateHandle) {
        // No viewer profile fields changed from this event.
      } else {
        await db
          .update(users)
          .set({
            ...(shouldUpdateDisplayName ? { youtubeDisplayName: input.youtubeDisplayName } : {}),
            ...(shouldUpdateHandle ? { youtubeHandle } : {}),
          })
          .where(eq(users.id, viewer.id));
      }
    }

    const serializedViewer = serializeViewer(viewer);
    const creditedViewer = await resolveUnifiedViewerForLinkedChannel(serializedViewer);
    // A shared identity may have been created by another community's quote command,
    // which deliberately does not initialize the default creator's economy.
    await db.insert(viewerBalances).values({
      viewerId: creditedViewer.id,
      currentBalance: 0,
      lifetimeEarned: 0,
      lifetimeSpent: 0,
    }).onConflictDoNothing({ target: viewerBalances.viewerId });
    if (input.eventType === "channel_subscription") {
      const [existingSubscriptionReward] = await db
        .select()
        .from(pointLedger)
        .where(
          and(
            eq(pointLedger.viewerId, creditedViewer.id),
            eq(pointLedger.kind, "channel_subscription"),
          ),
        )
        .limit(1);
      if (existingSubscriptionReward) {
        return {
          mode: "database" as const,
          deduped: false,
          eventLogInserted: true,
          viewerCreated,
          balanceUpdated: false,
          ledgerInserted: false,
          linkMatched: false,
          viewerId: creditedViewer.id,
          ignoredReason: "subscription_already_rewarded",
        };
      }
    }

    await db
      .update(viewerBalances)
      .set({
        currentBalance: sql`${viewerBalances.currentBalance} + ${eventAmount}`,
        lifetimeEarned:
          eventAmount > 0
            ? sql`${viewerBalances.lifetimeEarned} + ${eventAmount}`
            : viewerBalances.lifetimeEarned,
        lifetimeSpent:
          eventAmount < 0
            ? sql`${viewerBalances.lifetimeSpent} + ${Math.abs(eventAmount)}`
            : viewerBalances.lifetimeSpent,
        lastSyncedAt: new Date(),
      })
      .where(eq(viewerBalances.viewerId, creditedViewer.id));

    await db.insert(pointLedger).values({
      id: randomUUID(),
      viewerId: creditedViewer.id,
      kind:
        input.eventType === "presence_tick"
          ? "presence_tick"
          : input.eventType === "chat_bonus"
            ? "chat_bonus"
            : input.eventType === "channel_subscription"
              ? "channel_subscription"
              : "manual_adjustment",
      amount: eventAmount,
      source: input.eventType === "channel_subscription" ? "channel_subscription" : "streamerbot",
      externalEventId: input.eventId,
      metadata: input.payload,
      createdAt: new Date(input.occurredAt),
    });

    return {
      mode: "database" as const,
      deduped: false,
      eventLogInserted: true,
      viewerCreated,
      balanceUpdated: true,
      ledgerInserted: true,
      linkMatched: false,
      viewerId: creditedViewer.id,
    };
  }

  return {
    mode: "database" as const,
    deduped: false,
    eventLogInserted: true,
    viewerCreated: false,
    balanceUpdated: false,
    ledgerInserted: false,
    linkMatched: false,
    ignoredReason: "missing_amount_or_viewer_external_id",
  };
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

    await tx
      .update(viewerBalances)
      .set({
        currentBalance: sql`${viewerBalances.currentBalance} + ${redemption.costAtPurchase}`,
        lastSyncedAt: new Date(),
      })
      .where(eq(viewerBalances.viewerId, redemption.viewerId));

    await tx.insert(pointLedger).values({
      id: randomUUID(),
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
