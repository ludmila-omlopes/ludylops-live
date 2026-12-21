import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

import { DEFAULT_CREATOR_ID } from "@/lib/creators/defaults";

export const users = pgTable(
  "users",
  {
    id: varchar("id", { length: 64 }).primaryKey(),
    googleUserId: varchar("google_user_id", { length: 128 }),
    email: varchar("email", { length: 255 }),
    youtubeChannelId: varchar("youtube_channel_id", { length: 128 }).notNull(),
    youtubeDisplayName: varchar("youtube_display_name", { length: 255 }).notNull(),
    youtubeHandle: varchar("youtube_handle", { length: 255 }),
    avatarUrl: text("avatar_url"),
    isLinked: boolean("is_linked").default(false).notNull(),
    excludeFromRanking: boolean("exclude_from_ranking").default(false).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    youtubeChannelIdIdx: uniqueIndex("users_youtube_channel_id_idx").on(table.youtubeChannelId),
  }),
);

export const creators = pgTable(
  "creators",
  {
    id: varchar("id", { length: 64 }).primaryKey(),
    slug: varchar("slug", { length: 64 }).notNull(),
    displayName: varchar("display_name", { length: 255 }).notNull(),
    ownerUserId: varchar("owner_user_id", { length: 64 }).references(() => users.id),
    status: varchar("status", { length: 32 }).default("active").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    slugIdx: uniqueIndex("creators_slug_idx").on(table.slug),
    ownerUserIdIdx: index("creators_owner_user_id_idx").on(table.ownerUserId),
  }),
);

export const streamerbotCredentials = pgTable(
  "streamerbot_credentials",
  {
    id: varchar("id", { length: 64 }).primaryKey(),
    creatorId: varchar("creator_id", { length: 64 }).references(() => creators.id).notNull(),
    encryptedSecret: text("encrypted_secret").notNull(),
    status: varchar("status", { length: 16 }).default("active").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    retiringUntil: timestamp("retiring_until", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  },
  (table) => ({
    creatorIdIdx: index("streamerbot_credentials_creator_id_idx").on(table.creatorId),
  }),
);

export const creatorDomains = pgTable(
  "creator_domains",
  {
    id: varchar("id", { length: 64 }).primaryKey(),
    creatorId: varchar("creator_id", { length: 64 })
      .references(() => creators.id)
      .notNull(),
    hostname: varchar("hostname", { length: 255 }).notNull(),
    isPrimary: boolean("is_primary").default(false).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    hostnameIdx: uniqueIndex("creator_domains_hostname_idx").on(table.hostname),
    creatorIdIdx: index("creator_domains_creator_id_idx").on(table.creatorId),
  }),
);

export const creatorBranding = pgTable("creator_branding", {
  creatorId: varchar("creator_id", { length: 64 })
    .primaryKey()
    .references(() => creators.id),
  logoUrl: text("logo_url"),
  avatarUrl: text("avatar_url"),
  primaryColor: varchar("primary_color", { length: 16 }).default("#c7a2e9").notNull(),
  secondaryColor: varchar("secondary_color", { length: 16 }).default("#ff79c6").notNull(),
  backgroundColor: varchar("background_color", { length: 16 }).default("#f9f9f9").notNull(),
  accentColor: varchar("accent_color", { length: 16 }).default("#40a9ff").notNull(),
  fontHeading: varchar("font_heading", { length: 120 }).default("app-display").notNull(),
  fontBody: varchar("font_body", { length: 120 }).default("app-body").notNull(),
  borderRadius: integer("border_radius").default(0).notNull(),
  themeJson: jsonb("theme_json").default({}).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

export const creatorModules = pgTable(
  "creator_modules",
  {
    id: varchar("id", { length: 64 }).primaryKey(),
    creatorId: varchar("creator_id", { length: 64 })
      .references(() => creators.id)
      .notNull(),
    moduleKey: varchar("module_key", { length: 64 }).notNull(),
    status: varchar("status", { length: 32 }).default("installed").notNull(),
    configJson: jsonb("config_json").default({}).notNull(),
    installedAt: timestamp("installed_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    creatorModuleIdx: uniqueIndex("creator_modules_creator_module_idx").on(
      table.creatorId,
      table.moduleKey,
    ),
    creatorIdIdx: index("creator_modules_creator_id_idx").on(table.creatorId),
  }),
);

export const googleAccounts = pgTable(
  "google_accounts",
  {
    id: varchar("id", { length: 64 }).primaryKey(),
    googleUserId: varchar("google_user_id", { length: 128 }),
    email: varchar("email", { length: 255 }).notNull(),
    displayName: varchar("display_name", { length: 255 }),
    avatarUrl: text("avatar_url"),
    activeViewerId: varchar("active_viewer_id", { length: 64 }).references(() => users.id),
    crossAccountProtectionState: varchar("cross_account_protection_state", { length: 32 })
      .default("ok")
      .notNull(),
    crossAccountProtectionEvent: varchar("cross_account_protection_event", { length: 255 }),
    crossAccountProtectionReason: varchar("cross_account_protection_reason", { length: 255 }),
    crossAccountProtectionUpdatedAt: timestamp("cross_account_protection_updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    sessionsRevokedAt: timestamp("sessions_revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    googleUserIdIdx: uniqueIndex("google_accounts_google_user_id_idx").on(table.googleUserId),
    emailIdx: uniqueIndex("google_accounts_email_idx").on(table.email),
  }),
);

export const googleAccountViewers = pgTable(
  "google_account_viewers",
  {
    id: varchar("id", { length: 64 }).primaryKey(),
    googleAccountId: varchar("google_account_id", { length: 64 })
      .references(() => googleAccounts.id)
      .notNull(),
    viewerId: varchar("viewer_id", { length: 64 })
      .references(() => users.id)
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    googleAccountViewerIdx: uniqueIndex("google_account_viewers_account_viewer_idx").on(
      table.googleAccountId,
      table.viewerId,
    ),
    viewerIdIdx: uniqueIndex("google_account_viewers_viewer_id_idx").on(table.viewerId),
  }),
);

export const viewerBalances = pgTable("viewer_balances", {
  viewerId: varchar("viewer_id", { length: 64 })
    .primaryKey()
    .references(() => users.id),
  currentBalance: integer("current_balance").default(0).notNull(),
  lifetimeEarned: integer("lifetime_earned").default(0).notNull(),
  lifetimeSpent: integer("lifetime_spent").default(0).notNull(),
  lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }).defaultNow().notNull(),
});

// Additive storage: legacy deployments cannot read or mutate another creator's currency.
export const creatorBalances = pgTable("creator_balances", {
  creatorId: varchar("creator_id", { length: 64 }).references(() => creators.id).notNull(),
  viewerId: varchar("viewer_id", { length: 64 }).references(() => users.id).notNull(),
  currentBalance: integer("current_balance").default(0).notNull(),
  lifetimeEarned: integer("lifetime_earned").default(0).notNull(),
  lifetimeSpent: integer("lifetime_spent").default(0).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.creatorId, table.viewerId] }),
  viewerIdx: index("creator_balances_viewer_idx").on(table.viewerId),
  nonnegative: check("creator_balances_nonnegative", sql`${table.currentBalance} >= 0 AND ${table.lifetimeEarned} >= 0 AND ${table.lifetimeSpent} >= 0`),
  nonlegacy: check("creator_balances_nonlegacy", sql`${table.creatorId} <> 'creator_ludylops'`),
}));

export const creatorLedger = pgTable("creator_ledger", {
  id: varchar("id", { length: 64 }).primaryKey(),
  creatorId: varchar("creator_id", { length: 64 }).references(() => creators.id).notNull(),
  viewerId: varchar("viewer_id", { length: 64 }).references(() => users.id).notNull(),
  operationKey: varchar("operation_key", { length: 128 }).notNull(),
  kind: varchar("kind", { length: 16 }).notNull(),
  amount: integer("amount").notNull(),
  reason: varchar("reason", { length: 160 }).notNull(),
  refundOf: varchar("refund_of", { length: 64 }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  eventIdx: uniqueIndex("creator_ledger_operation_idx").on(table.creatorId, table.operationKey),
  refundIdx: uniqueIndex("creator_ledger_refund_idx").on(table.creatorId, table.refundOf),
  historyIdx: index("creator_ledger_history_idx").on(table.creatorId, table.viewerId, table.createdAt),
  nonlegacy: check("creator_ledger_nonlegacy", sql`${table.creatorId} <> 'creator_ludylops'`),
}));

// Source IDs deliberately survive deletion of a merged identity.
export const economyViewerRedirects = pgTable("economy_viewer_redirects", {
  sourceViewerId: varchar("source_viewer_id", { length: 64 }).primaryKey(),
  targetViewerId: varchar("target_viewer_id", { length: 64 }).references(() => users.id).notNull(),
});

// New communities never enter the legacy catalog/bridge queue.
export const creatorCatalogItems = pgTable("creator_catalog_items", {
  creatorId: varchar("creator_id", { length: 64 }).references(() => creators.id).notNull(),
  id: varchar("id", { length: 64 }).notNull(),
  name: varchar("name", { length: 120 }).notNull(),
  description: varchar("description", { length: 1000 }).notNull(),
  cost: integer("cost").notNull(),
  stock: integer("stock"),
  isActive: boolean("is_active").default(false).notNull(),
  globalCooldownSeconds: integer("global_cooldown_seconds").default(0).notNull(),
  viewerCooldownSeconds: integer("viewer_cooldown_seconds").default(0).notNull(),
  streamerbotActionRef: varchar("streamerbot_action_ref", { length: 255 }).notNull(),
  revision: integer("revision").default(1).notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.creatorId, t.id] }),
  nonlegacy: check("creator_catalog_nonlegacy", sql`${t.creatorId} <> 'creator_ludylops'`),
  values: check("creator_catalog_values", sql`${t.cost} > 0 AND (${t.stock} IS NULL OR ${t.stock} >= 0) AND ${t.globalCooldownSeconds} >= 0 AND ${t.viewerCooldownSeconds} >= 0`),
}));

export const creatorRedemptions = pgTable("creator_redemptions", {
  id: varchar("id", { length: 64 }).primaryKey(),
  creatorId: varchar("creator_id", { length: 64 }).references(() => creators.id).notNull(),
  viewerId: varchar("viewer_id", { length: 64 }).references(() => users.id).notNull(),
  catalogItemId: varchar("catalog_item_id", { length: 64 }).notNull(),
  itemName: varchar("item_name", { length: 120 }).notNull(),
  actionRef: varchar("action_ref", { length: 255 }).notNull(),
  status: varchar("status", { length: 32 }).default("queued").notNull(),
  costAtPurchase: integer("cost_at_purchase").notNull(),
  idempotencyKey: varchar("idempotency_key", { length: 128 }).notNull(),
  debitId: varchar("debit_id", { length: 64 }).references(() => creatorLedger.id).notNull(),
  bridgeAttemptCount: integer("bridge_attempt_count").default(0).notNull(),
  claimedByBridgeId: varchar("claimed_by_bridge_id", { length: 64 }),
  claimedAt: timestamp("claimed_at", { withTimezone: true }),
  executionNote: varchar("execution_note", { length: 255 }),
  queuedAt: timestamp("queued_at", { withTimezone: true }).defaultNow().notNull(),
  executedAt: timestamp("executed_at", { withTimezone: true }),
  failedAt: timestamp("failed_at", { withTimezone: true }),
  failureReason: varchar("failure_reason", { length: 255 }),
}, (t) => ({
  eventIdx: uniqueIndex("creator_redemptions_event_idx").on(t.creatorId, t.idempotencyKey),
  queueIdx: index("creator_redemptions_queue_idx").on(t.creatorId, t.status, t.queuedAt),
  historyIdx: index("creator_redemptions_history_idx").on(t.creatorId, t.viewerId, t.queuedAt),
  itemIdx: index("creator_redemptions_item_idx").on(t.creatorId, t.catalogItemId, t.queuedAt),
  nonlegacy: check("creator_redemptions_nonlegacy", sql`${t.creatorId} <> 'creator_ludylops'`),
}));

export const creatorBridgeStatus = pgTable("creator_bridge_status", {
  creatorId: varchar("creator_id", { length: 64 }).references(() => creators.id).notNull(),
  bridgeId: varchar("bridge_id", { length: 64 }).notNull(),
  lastHeartbeatAt: timestamp("last_heartbeat_at", { withTimezone: true }).defaultNow().notNull(),
}, t => ({
  pk: primaryKey({ columns: [t.creatorId, t.bridgeId] }),
  nonlegacy: check("creator_bridge_status_nonlegacy", sql`${t.creatorId} <> 'creator_ludylops'`),
}));

export const creatorRedemptionResolutions = pgTable("creator_redemption_resolutions", {
  redemptionId: varchar("redemption_id", { length: 64 }).primaryKey().references(() => creatorRedemptions.id),
  creatorId: varchar("creator_id", { length: 64 }).references(() => creators.id).notNull(),
  // Historical actor, intentionally not an FK: account consolidation must not rewrite the audit.
  ownerViewerId: varchar("owner_viewer_id", { length: 64 }).notNull(),
  outcome: varchar("outcome", { length: 16 }).notNull(),
  note: varchar("note", { length: 255 }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, t => ({
  creatorIdx: index("creator_resolutions_creator_idx").on(t.creatorId, t.createdAt),
  nonlegacy: check("creator_resolutions_nonlegacy", sql`${t.creatorId} <> 'creator_ludylops'`),
  validOutcome: check("creator_resolutions_outcome", sql`${t.outcome} in ('completed', 'failed')`),
}));

export const viewerLinks = pgTable(
  "viewer_links",
  {
    id: varchar("id", { length: 64 }).primaryKey(),
    googleAccountId: varchar("google_account_id", { length: 64 })
      .references(() => googleAccounts.id)
      .notNull(),
    linkCode: varchar("link_code", { length: 32 }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
  },
  (table) => ({
    googleAccountIdIdx: uniqueIndex("viewer_links_google_account_id_idx").on(table.googleAccountId),
    codeIdx: uniqueIndex("viewer_links_code_idx").on(table.linkCode),
  }),
);

export const catalogItems = pgTable(
  "catalog_items",
  {
    id: varchar("id", { length: 64 }).primaryKey(),
    slug: varchar("slug", { length: 128 }).notNull(),
    name: varchar("name", { length: 255 }).notNull(),
    description: text("description").notNull(),
    type: varchar("type", { length: 64 }).notNull(),
    cost: integer("cost").notNull(),
    isActive: boolean("is_active").default(true).notNull(),
    globalCooldownSeconds: integer("global_cooldown_seconds").default(0).notNull(),
    viewerCooldownSeconds: integer("viewer_cooldown_seconds").default(0).notNull(),
    stock: integer("stock"),
    previewImageUrl: text("preview_image_url"),
    accentColor: varchar("accent_color", { length: 16 }).default("#b4ff39").notNull(),
    isFeatured: boolean("is_featured").default(false).notNull(),
    streamerbotActionRef: varchar("streamerbot_action_ref", { length: 255 }).notNull(),
    streamerbotArgsTemplate: jsonb("streamerbot_args_template").default({}).notNull(),
  },
  (table) => ({
    slugIdx: uniqueIndex("catalog_items_slug_idx").on(table.slug),
  }),
);

export const pointLedger = pgTable(
  "point_ledger",
  {
    id: varchar("id", { length: 64 }).primaryKey(),
    creatorId: varchar("creator_id", { length: 64 })
      .references(() => creators.id)
      .notNull()
      .default(DEFAULT_CREATOR_ID),
    viewerId: varchar("viewer_id", { length: 64 })
      .references(() => users.id)
      .notNull(),
    kind: varchar("kind", { length: 64 }).notNull(),
    amount: integer("amount").notNull(),
    source: varchar("source", { length: 64 }).notNull(),
    externalEventId: varchar("external_event_id", { length: 128 }),
    metadata: jsonb("metadata").default({}).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    eventIdx: uniqueIndex("point_ledger_external_event_idx").on(table.externalEventId),
    creatorIdIdx: index("point_ledger_creator_id_idx").on(table.creatorId),
    viewerCreatedIdx: index("point_ledger_viewer_created_idx").on(table.viewerId, table.createdAt),
  }),
);

export const bets = pgTable("bets", {
  id: varchar("id", { length: 64 }).primaryKey(),
  creatorId: varchar("creator_id", { length: 64 })
    .references(() => creators.id)
    .notNull()
    .default(DEFAULT_CREATOR_ID),
  question: text("question").notNull(),
  optionMode: varchar("option_mode", { length: 32 }).default("preset").notNull(),
  status: varchar("status", { length: 32 }).notNull(),
  openedAt: timestamp("opened_at", { withTimezone: true }),
  closesAt: timestamp("closes_at", { withTimezone: true }).notNull(),
  lockedAt: timestamp("locked_at", { withTimezone: true }),
  resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
  winningOptionId: varchar("winning_option_id", { length: 64 }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  creatorIdIdx: index("bets_creator_id_idx").on(table.creatorId),
}));

export const betOptions = pgTable("bet_options", {
  id: varchar("id", { length: 64 }).primaryKey(),
  creatorId: varchar("creator_id", { length: 64 })
    .references(() => creators.id)
    .notNull()
    .default(DEFAULT_CREATOR_ID),
  betId: varchar("bet_id", { length: 64 })
    .references(() => bets.id)
    .notNull(),
  label: varchar("label", { length: 255 }).notNull(),
  sortOrder: integer("sort_order").default(0).notNull(),
  poolAmount: integer("pool_amount").default(0).notNull(),
}, (table) => ({
  creatorIdIdx: index("bet_options_creator_id_idx").on(table.creatorId),
}));

export const betEntries = pgTable(
  "bet_entries",
  {
    id: varchar("id", { length: 64 }).primaryKey(),
    creatorId: varchar("creator_id", { length: 64 })
      .references(() => creators.id)
      .notNull()
      .default(DEFAULT_CREATOR_ID),
    betId: varchar("bet_id", { length: 64 })
      .references(() => bets.id)
      .notNull(),
    optionId: varchar("option_id", { length: 64 })
      .references(() => betOptions.id)
      .notNull(),
    viewerId: varchar("viewer_id", { length: 64 })
      .references(() => users.id)
      .notNull(),
    amount: integer("amount").notNull(),
    isHouseEntry: boolean("is_house_entry").default(false).notNull(),
    payoutAmount: integer("payout_amount"),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    refundedAt: timestamp("refunded_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    betViewerIdx: uniqueIndex("bet_entries_bet_viewer_idx").on(table.betId, table.viewerId),
    creatorIdIdx: index("bet_entries_creator_id_idx").on(table.creatorId),
    viewerIdx: index("bet_entries_viewer_id_idx").on(table.viewerId),
  }),
);

export const liveLikeGoals = pgTable("live_like_goals", {
  id: varchar("id", { length: 64 }).primaryKey(),
  creatorId: varchar("creator_id", { length: 64 })
    .references(() => creators.id)
    .notNull()
    .default(DEFAULT_CREATOR_ID),
  label: varchar("label", { length: 255 }),
  targetLikeCount: integer("target_like_count").notNull(),
  rewardAmount: integer("reward_amount").notNull(),
  isActive: boolean("is_active").default(true).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  creatorIdIdx: index("live_like_goals_creator_id_idx").on(table.creatorId),
}));

export const liveLikeGoalRewards = pgTable(
  "live_like_goal_rewards",
  {
    id: varchar("id", { length: 64 }).primaryKey(),
    creatorId: varchar("creator_id", { length: 64 })
      .references(() => creators.id)
      .notNull()
      .default(DEFAULT_CREATOR_ID),
    goalId: varchar("goal_id", { length: 64 })
      .references(() => liveLikeGoals.id)
      .notNull(),
    broadcastId: varchar("broadcast_id", { length: 128 }).notNull(),
    likeCount: integer("like_count").notNull(),
    rewardAmount: integer("reward_amount").notNull(),
    rewardedViewerCount: integer("rewarded_viewer_count").notNull(),
    totalAmount: integer("total_amount").notNull(),
    paidAt: timestamp("paid_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    goalBroadcastIdx: uniqueIndex("live_like_goal_rewards_goal_broadcast_idx").on(
      table.goalId,
      table.broadcastId,
    ),
    creatorIdIdx: index("live_like_goal_rewards_creator_id_idx").on(table.creatorId),
  }),
);

export const gameSuggestions = pgTable("game_suggestions", {
  id: varchar("id", { length: 64 }).primaryKey(),
  creatorId: varchar("creator_id", { length: 64 })
    .references(() => creators.id)
    .notNull()
    .default(DEFAULT_CREATOR_ID),
  viewerId: varchar("viewer_id", { length: 64 })
    .references(() => users.id)
    .notNull(),
  slug: varchar("slug", { length: 160 }).notNull(),
  name: varchar("name", { length: 255 }).notNull(),
  description: text("description"),
  linkUrl: text("link_url"),
  igdbId: integer("igdb_id"),
  canonicalName: varchar("canonical_name", { length: 255 }),
  coverImageUrl: text("cover_image_url"),
  releaseYear: integer("release_year"),
  platforms: jsonb("platforms").default([]).notNull(),
  genres: jsonb("genres").default([]).notNull(),
  hltbId: varchar("hltb_id", { length: 32 }),
  hltbName: varchar("hltb_name", { length: 255 }),
  hltbMainStoryMinutes: integer("hltb_main_story_minutes"),
  hltbMainExtraMinutes: integer("hltb_main_extra_minutes"),
  hltbCompletionistMinutes: integer("hltb_completionist_minutes"),
  hltbSimilarity: integer("hltb_similarity"),
  hltbFetchedAt: timestamp("hltb_fetched_at", { withTimezone: true }),
  isOwned: boolean("is_owned").default(false).notNull(),
  psPlusAvailable: boolean("ps_plus_available").default(false).notNull(),
  psPlusRegion: varchar("ps_plus_region", { length: 16 }),
  psPlusTier: varchar("ps_plus_tier", { length: 32 }),
  psPlusProductId: varchar("ps_plus_product_id", { length: 128 }),
  psPlusTitleId: varchar("ps_plus_title_id", { length: 64 }),
  psPlusProductUrl: text("ps_plus_product_url"),
  psPlusCheckedAt: timestamp("ps_plus_checked_at", { withTimezone: true }),
  psPlusLastSeenAt: timestamp("ps_plus_last_seen_at", { withTimezone: true }),
  steamAppId: integer("steam_app_id"),
  steamName: varchar("steam_name", { length: 255 }),
  steamStoreUrl: text("steam_store_url"),
  steamCurrency: varchar("steam_currency", { length: 8 }),
  steamInitialPrice: integer("steam_initial_price"),
  steamFinalPrice: integer("steam_final_price"),
  steamDiscountPercent: integer("steam_discount_percent"),
  steamIsFree: boolean("steam_is_free").default(false).notNull(),
  steamMatchConfidence: varchar("steam_match_confidence", { length: 32 }),
  steamCheckedAt: timestamp("steam_checked_at", { withTimezone: true }),
  steamLastPriceAt: timestamp("steam_last_price_at", { withTimezone: true }),
  status: varchar("status", { length: 32 }).notNull(),
  totalVotes: integer("total_votes").default(0).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  creatorIdIdx: index("game_suggestions_creator_id_idx").on(table.creatorId),
  steamAppIdIdx: index("game_suggestions_steam_app_id_idx").on(table.steamAppId),
}));

export const gameSuggestionBoosts = pgTable(
  "game_suggestion_boosts",
  {
    id: varchar("id", { length: 64 }).primaryKey(),
    creatorId: varchar("creator_id", { length: 64 })
      .references(() => creators.id)
      .notNull()
      .default(DEFAULT_CREATOR_ID),
    suggestionId: varchar("suggestion_id", { length: 64 })
      .references(() => gameSuggestions.id)
      .notNull(),
    viewerId: varchar("viewer_id", { length: 64 })
      .references(() => users.id)
      .notNull(),
    amount: integer("amount").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    suggestionIdx: index("game_suggestion_boosts_suggestion_id_idx").on(table.suggestionId),
    creatorIdIdx: index("game_suggestion_boosts_creator_id_idx").on(table.creatorId),
    viewerIdx: index("game_suggestion_boosts_viewer_id_idx").on(table.viewerId),
  }),
);

export const psPlusCatalogItems = pgTable(
  "ps_plus_catalog_items",
  {
    id: varchar("id", { length: 160 }).primaryKey(),
    region: varchar("region", { length: 16 }).notNull(),
    tier: varchar("tier", { length: 32 }).notNull(),
    productId: varchar("product_id", { length: 128 }).notNull(),
    titleId: varchar("title_id", { length: 64 }),
    name: varchar("name", { length: 255 }).notNull(),
    normalizedName: varchar("normalized_name", { length: 255 }).notNull(),
    productUrl: text("product_url").notNull(),
    platforms: jsonb("platforms").default([]).notNull(),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).defaultNow().notNull(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    productRegionIdx: uniqueIndex("ps_plus_catalog_items_region_product_idx").on(
      table.region,
      table.productId,
    ),
    normalizedNameIdx: index("ps_plus_catalog_items_region_normalized_name_idx").on(
      table.region,
      table.normalizedName,
    ),
  }),
);

export const psPlusCatalogSyncState = pgTable("ps_plus_catalog_sync_state", {
  region: varchar("region", { length: 16 }).primaryKey(),
  tier: varchar("tier", { length: 32 }).notNull(),
  status: varchar("status", { length: 32 }).notNull(),
  itemCount: integer("item_count").default(0).notNull(),
  syncedAt: timestamp("synced_at", { withTimezone: true }),
  nextSyncAt: timestamp("next_sync_at", { withTimezone: true }),
  lastError: text("last_error"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

export const videoSuggestions = pgTable("video_suggestions", {
  id: varchar("id", { length: 64 }).primaryKey(),
  creatorId: varchar("creator_id", { length: 64 })
    .references(() => creators.id)
    .notNull()
    .default(DEFAULT_CREATOR_ID),
  viewerId: varchar("viewer_id", { length: 64 })
    .references(() => users.id)
    .notNull(),
  youtubeVideoId: varchar("youtube_video_id", { length: 32 }).notNull(),
  title: varchar("title", { length: 255 }).notNull(),
  creatorName: varchar("creator_name", { length: 255 }).notNull(),
  thumbnailUrl: text("thumbnail_url").notNull(),
  videoUrl: text("video_url").notNull(),
  reason: text("reason"),
  status: varchar("status", { length: 32 }).notNull(),
  totalVotes: integer("total_votes").default(0).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  creatorIdIdx: index("video_suggestions_creator_id_idx").on(table.creatorId),
  statusCheck: check("video_suggestions_status_check", sql`${table.status} IN ('open', 'accepted', 'reacted', 'rejected')`),
}));

export const videoSuggestionBoosts = pgTable(
  "video_suggestion_boosts",
  {
    id: varchar("id", { length: 64 }).primaryKey(),
    creatorId: varchar("creator_id", { length: 64 })
      .references(() => creators.id)
      .notNull()
      .default(DEFAULT_CREATOR_ID),
    suggestionId: varchar("suggestion_id", { length: 64 })
      .references(() => videoSuggestions.id)
      .notNull(),
    viewerId: varchar("viewer_id", { length: 64 })
      .references(() => users.id)
      .notNull(),
    amount: integer("amount").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    suggestionIdx: index("video_suggestion_boosts_suggestion_id_idx").on(table.suggestionId),
    creatorIdIdx: index("video_suggestion_boosts_creator_id_idx").on(table.creatorId),
    viewerIdx: index("video_suggestion_boosts_viewer_id_idx").on(table.viewerId),
  }),
);

export const creatorSuggestions = pgTable("creator_suggestions", {
  id: varchar("id", { length: 64 }).primaryKey(),
  creatorId: varchar("creator_id", { length: 64 })
    .references(() => creators.id)
    .notNull()
    .default(DEFAULT_CREATOR_ID),
  viewerId: varchar("viewer_id", { length: 64 })
    .references(() => users.id)
    .notNull(),
  slug: varchar("slug", { length: 160 }).notNull(),
  name: varchar("name", { length: 255 }).notNull(),
  channelUrl: text("channel_url").notNull(),
  platform: varchar("platform", { length: 32 }).notNull(),
  category: varchar("category", { length: 120 }),
  reason: text("reason"),
  status: varchar("status", { length: 32 }).notNull(),
  totalVotes: integer("total_votes").default(0).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  creatorIdIdx: index("creator_suggestions_creator_id_idx").on(table.creatorId),
}));

export const creatorSuggestionBoosts = pgTable(
  "creator_suggestion_boosts",
  {
    id: varchar("id", { length: 64 }).primaryKey(),
    creatorId: varchar("creator_id", { length: 64 })
      .references(() => creators.id)
      .notNull()
      .default(DEFAULT_CREATOR_ID),
    suggestionId: varchar("suggestion_id", { length: 64 })
      .references(() => creatorSuggestions.id)
      .notNull(),
    viewerId: varchar("viewer_id", { length: 64 })
      .references(() => users.id)
      .notNull(),
    amount: integer("amount").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    suggestionIdx: index("creator_suggestion_boosts_suggestion_id_idx").on(table.suggestionId),
    creatorIdIdx: index("creator_suggestion_boosts_creator_id_idx").on(table.creatorId),
    viewerIdx: index("creator_suggestion_boosts_viewer_id_idx").on(table.viewerId),
  }),
);

export const productRecommendations = pgTable(
  "product_recommendations",
  {
    id: varchar("id", { length: 64 }).primaryKey(),
    creatorId: varchar("creator_id", { length: 64 })
      .references(() => creators.id)
      .notNull()
      .default(DEFAULT_CREATOR_ID),
    slug: varchar("slug", { length: 160 }).notNull(),
    name: varchar("name", { length: 255 }).notNull(),
    category: varchar("category", { length: 32 }).notNull(),
    context: text("context").notNull(),
    imageUrl: text("image_url").notNull(),
    href: text("href").notNull(),
    storeLabel: varchar("store_label", { length: 120 }).notNull(),
    linkKind: varchar("link_kind", { length: 32 }).notNull(),
    moderationStatus: varchar("moderation_status", { length: 32 }).default("approved").notNull(),
    isActive: boolean("is_active").default(true).notNull(),
    sortOrder: integer("sort_order").default(0).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    slugIdx: uniqueIndex("product_recommendations_slug_idx").on(table.slug),
    creatorIdIdx: index("product_recommendations_creator_id_idx").on(table.creatorId),
    moderationStatusIdx: index("product_recommendations_moderation_status_idx").on(
      table.moderationStatus,
    ),
  }),
);

export const redemptions = pgTable(
  "redemptions",
  {
    id: varchar("id", { length: 64 }).primaryKey(),
    creatorId: varchar("creator_id", { length: 64 })
      .references(() => creators.id)
      .notNull()
      .default(DEFAULT_CREATOR_ID),
    viewerId: varchar("viewer_id", { length: 64 })
      .references(() => users.id)
      .notNull(),
    catalogItemId: varchar("catalog_item_id", { length: 64 })
      .references(() => catalogItems.id)
      .notNull(),
    status: varchar("status", { length: 32 }).notNull(),
    costAtPurchase: integer("cost_at_purchase").notNull(),
    requestSource: varchar("request_source", { length: 32 }).default("web").notNull(),
    idempotencyKey: varchar("idempotency_key", { length: 128 }).notNull(),
    bridgeAttemptCount: integer("bridge_attempt_count").default(0).notNull(),
    claimedByBridgeId: varchar("claimed_by_bridge_id", { length: 64 }),
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    executionNote: varchar("execution_note", { length: 255 }),
    queuedAt: timestamp("queued_at", { withTimezone: true }).defaultNow().notNull(),
    executedAt: timestamp("executed_at", { withTimezone: true }),
    failedAt: timestamp("failed_at", { withTimezone: true }),
    failureReason: text("failure_reason"),
  },
  (table) => ({
    viewerIdx: index("redemptions_viewer_id_idx").on(table.viewerId),
    creatorIdIdx: index("redemptions_creator_id_idx").on(table.creatorId),
    statusQueuedIdx: index("redemptions_status_queued_at_idx").on(table.status, table.queuedAt),
  }),
);

export const bridgeClients = pgTable(
  "bridge_clients",
  {
    id: varchar("id", { length: 64 }).primaryKey(),
    creatorId: varchar("creator_id", { length: 64 })
      .references(() => creators.id)
      .notNull()
      .default(DEFAULT_CREATOR_ID),
    machineKey: varchar("machine_key", { length: 128 }).notNull(),
    label: varchar("label", { length: 255 }).notNull(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    machineKeyIdx: uniqueIndex("bridge_clients_machine_key_idx").on(table.machineKey),
    creatorIdIdx: index("bridge_clients_creator_id_idx").on(table.creatorId),
  }),
);

export const streamerbotEventLog = pgTable(
  "streamerbot_event_log",
  {
    id: varchar("id", { length: 64 }).primaryKey(),
    creatorId: varchar("creator_id", { length: 64 })
      .references(() => creators.id)
      .notNull()
      .default(DEFAULT_CREATOR_ID),
    eventId: varchar("event_id", { length: 128 }).notNull(),
    eventType: varchar("event_type", { length: 64 }).notNull(),
    viewerExternalId: varchar("viewer_external_id", { length: 128 }),
    payload: jsonb("payload").default({}).notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    signatureValid: boolean("signature_valid").default(true).notNull(),
  },
  (table) => ({
    eventIdIdx: uniqueIndex("streamerbot_event_id_idx").on(table.eventId),
    creatorIdIdx: index("streamerbot_event_log_creator_id_idx").on(table.creatorId),
  }),
);

export const quotes = pgTable(
  "quotes",
  {
    id: varchar("id", { length: 64 }).primaryKey(),
    creatorId: varchar("creator_id", { length: 64 }).default(DEFAULT_CREATOR_ID).notNull().references(() => creators.id),
    quoteNumber: integer("quote_number").notNull(),
    body: text("body").notNull(),
    createdByViewerId: varchar("created_by_viewer_id", { length: 64 })
      .references(() => users.id)
      .notNull(),
    createdByDisplayName: varchar("created_by_display_name", { length: 255 }).notNull(),
    createdByYoutubeHandle: varchar("created_by_youtube_handle", { length: 255 }),
    source: varchar("source", { length: 64 }).default("streamerbot_chat").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    quoteNumberIdx: uniqueIndex("quotes_creator_quote_number_idx").on(table.creatorId, table.quoteNumber),
  }),
);

export const googleRiscDeliveries = pgTable("google_risc_deliveries", {
  jti: varchar("jti", { length: 255 }).primaryKey(),
  eventTypes: jsonb("event_types").default([]).notNull(),
  receivedAt: timestamp("received_at", { withTimezone: true }).defaultNow().notNull(),
  issuedAt: timestamp("issued_at", { withTimezone: true }),
  processedAt: timestamp("processed_at", { withTimezone: true }),
  matchedAccountCount: integer("matched_account_count").default(0).notNull(),
  lastError: text("last_error"),
});

export const quoteOverlayState = pgTable("quote_overlay_state", {
  creatorId: varchar("creator_id", { length: 64 }).default(DEFAULT_CREATOR_ID).notNull().references(() => creators.id),
  slot: varchar("slot", { length: 32 }).notNull(),
  overlayId: varchar("overlay_id", { length: 64 }).notNull(),
  quoteNumber: integer("quote_number").notNull(),
  quoteBody: text("quote_body").notNull(),
  createdByDisplayName: varchar("created_by_display_name", { length: 255 }).notNull(),
  createdByYoutubeHandle: varchar("created_by_youtube_handle", { length: 255 }),
  requestedByViewerId: varchar("requested_by_viewer_id", { length: 64 })
    .references(() => users.id)
    .notNull(),
  requestedByDisplayName: varchar("requested_by_display_name", { length: 255 }).notNull(),
  requestedByYoutubeHandle: varchar("requested_by_youtube_handle", { length: 255 }),
  source: varchar("source", { length: 64 }).default("streamerbot_chat").notNull(),
  cost: integer("cost").notNull(),
  activatedAt: timestamp("activated_at", { withTimezone: true }).defaultNow().notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
}, (table) => [primaryKey({ columns: [table.creatorId, table.slot] })]);

export const obsOverlayControl = pgTable("obs_overlay_control", {
  creatorId: varchar("creator_id", { length: 64 }).default(DEFAULT_CREATOR_ID).notNull().references(() => creators.id),
  key: varchar("key", { length: 64 }).notNull(),
  status: varchar("status", { length: 32 }).default("active").notNull(),
  pausedAt: timestamp("paused_at", { withTimezone: true }),
  resumedAt: timestamp("resumed_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  updatedBy: varchar("updated_by", { length: 255 }),
  lastError: text("last_error"),
}, (table) => [primaryKey({ columns: [table.creatorId, table.key] })]);

export const quoteOverlayQueue = pgTable("quote_overlay_queue", {
  creatorId: varchar("creator_id", { length: 64 }).default(DEFAULT_CREATOR_ID).notNull().references(() => creators.id),
  id: varchar("id", { length: 64 }).primaryKey(),
  quoteNumber: integer("quote_number").notNull(),
  quoteBody: text("quote_body").notNull(),
  createdByDisplayName: varchar("created_by_display_name", { length: 255 }).notNull(),
  createdByYoutubeHandle: varchar("created_by_youtube_handle", { length: 255 }),
  requestedByViewerId: varchar("requested_by_viewer_id", { length: 64 })
    .references(() => users.id)
    .notNull(),
  requestedByDisplayName: varchar("requested_by_display_name", { length: 255 }).notNull(),
  requestedByYoutubeHandle: varchar("requested_by_youtube_handle", { length: 255 }),
  source: varchar("source", { length: 64 }).default("streamerbot_chat").notNull(),
  cost: integer("cost").notNull(),
  displayDurationSeconds: integer("display_duration_seconds").notNull(),
  status: varchar("status", { length: 32 }).default("queued").notNull(),
  queuedAt: timestamp("queued_at", { withTimezone: true }).defaultNow().notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  processedAt: timestamp("processed_at", { withTimezone: true }),
  cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
  failureReason: text("failure_reason"),
}, (table) => [index("quote_overlay_queue_creator_id_idx").on(table.creatorId)]);

export const streamerbotCounters = pgTable("streamerbot_counters", {
  key: varchar("key", { length: 64 }).primaryKey(),
  value: integer("value").default(0).notNull(),
  lastResetAt: timestamp("last_reset_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  metadata: jsonb("metadata").default({}).notNull(),
});
