import { randomUUID } from "node:crypto";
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
import type {
  BetEntryRecord,
  BetOptionRecord,
  BetRecord,
  BridgeClientRecord,
  CatalogItemRecord,
  CreatorSuggestionBoostRecord,
  CreatorSuggestionRecord,
  GameSuggestionBoostRecord,
  GameSuggestionRecord,
  GoogleAccountRecord,
  GoogleAccountViewerRecord,
  GoogleRiscDeliveryRecord,
  LedgerEntryRecord,
  LiveLikeGoalRecord,
  LiveLikeGoalRewardRecord,
  ObsOverlayControlRecord,
  QuoteOverlayStateRecord,
  QuoteOverlayQueueRecord,
  QuoteRecord,
  ProductRecommendationRecord,
  RedemptionRecord,
  StreamerbotEventType,
  StreamerbotCounterRecord,
  VideoSuggestionBoostRecord,
  VideoSuggestionRecord,
  ViewerBalanceRecord,
  ViewerLinkRecord,
  ViewerRecord,
} from "@/lib/types";

/** Data of the demonstration mode: it lives in memory and starts over with the server. */

export type DemoStore = {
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

export type QuoteDemoStore = Pick<DemoStore, "quotes" | "quoteOverlayState" | "obsOverlayControl" | "quoteOverlayQueue">;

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

export function getDemoStore(): DemoStore {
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

export function getBalance(store: DemoStore, viewerId: string) {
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

export function createLedgerEntry(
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

export function getDemoViewerById(store: DemoStore, viewerId: string) {
  return store.viewers.find((entry) => entry.id === viewerId) ?? null;
}

export function getDemoViewerByYoutubeChannelId(store: DemoStore, youtubeChannelId: string) {
  return store.viewers.find((entry) => entry.youtubeChannelId === youtubeChannelId) ?? null;
}

export function getDemoViewerGoogleAccountLink(store: DemoStore, viewerId: string) {
  return store.googleAccountViewers.find((entry) => entry.viewerId === viewerId) ?? null;
}
