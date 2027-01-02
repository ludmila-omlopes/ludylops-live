import { inArray } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { getDemoStore } from "@/lib/db/demo-store";
import { streamerbotCounters } from "@/lib/db/schema";
import { isDemoMode } from "@/lib/env";
import { GAME_SUGGESTION_CREATION_COST } from "@/lib/game-suggestions/constants";
import type { PipetzPricingRecord, StreamerbotCounterRecord } from "@/lib/types";
import { VIDEO_SUGGESTION_CREATION_COST } from "@/lib/video-suggestions/constants";

export const QUOTE_OVERLAY_COST = 50;

export const PIPETZ_PRICING_SETTING_SCOPE_TYPE = "setting";

const PIPETZ_PRICING_SETTING_SCOPE_KEY = "pipetz_pricing";

const PIPETZ_PRICING_SETTING_KEYS = {
  gameSuggestionCost: "pricing_game_suggestion",
  videoSuggestionCost: "pricing_video_suggestion",
  quoteOverlayCost: "pricing_quote_overlay",
} as const;

const DEFAULT_PIPETZ_PRICING: PipetzPricingRecord = {
  gameSuggestionCost: GAME_SUGGESTION_CREATION_COST,
  videoSuggestionCost: VIDEO_SUGGESTION_CREATION_COST,
  quoteOverlayCost: QUOTE_OVERLAY_COST,
  updatedAt: null,
  updatedBy: null,
};

export function isMissingStreamerbotCountersTableError(error: unknown) {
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
