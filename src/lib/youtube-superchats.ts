import { z } from "zod";
import { safeYoutubeStickerUrl } from "@/lib/youtube-stickers";

const MESSAGE_MAX_CHARS = 500;

/** A paid message is never rejected for its length: it is cleaned and shortened without splitting an emoji. */
function cleanMessage(value: string) {
  const characters = Array.from(value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim());
  return characters.length > MESSAGE_MAX_CHARS ? `${characters.slice(0, MESSAGE_MAX_CHARS - 1).join("")}…` : characters.join("");
}

export const superChatSchema = z.object({
  messageId: z.string().trim().min(1).max(256),
  displayName: z.string().trim().max(255).default(""),
  /** Text already formatted by YouTube, such as "R$ 10,00". Never parsed as a number. */
  amount: z.string().trim().max(64).default(""),
  message: z.string().max(10_000).default("").transform(cleanMessage),
  /** YouTube paid-message tier; it only picks the color. */
  tier: z.number().int().min(0).max(100).default(1),
  avatarUrl: z.string().max(2048).nullable().optional().transform(safeYoutubeStickerUrl),
}).strict();

export type SuperChatInput = z.input<typeof superChatSchema>;
export type SuperChatAlert = {
  id: string;
  receivedAt: string;
  displayName: string;
  amount: string;
  message: string;
  tier: number;
  avatarUrl: string | null;
};
export type SuperChatBatch = { alerts: SuperChatAlert[]; cursor: string };

export function isSuperChatAlert(value: unknown): value is SuperChatAlert {
  const alert = value as SuperChatAlert | null;
  return typeof alert?.id === "string" && typeof alert.receivedAt === "string" && typeof alert.displayName === "string" &&
    typeof alert.amount === "string" && typeof alert.message === "string" && Number.isInteger(alert.tier) &&
    (alert.avatarUrl === null || typeof alert.avatarUrl === "string");
}

const TIER_COLORS = [
  { background: "#1565c0", color: "#ffffff" },
  { background: "#00e5ff", color: "#000000" },
  { background: "#1de9b6", color: "#000000" },
  { background: "#ffca28", color: "#000000" },
  { background: "#f57c00", color: "#000000" },
  { background: "#c2185b", color: "#ffffff" },
  { background: "#d00000", color: "#ffffff" },
];

/** Follows the blue-to-red scale viewers know from the YouTube chat; higher tiers stay red. */
export function superChatColors(tier: number) {
  return TIER_COLORS[Math.min(Math.max(tier, 1), TIER_COLORS.length) - 1];
}

/** 8 seconds, plus reading time for longer messages, up to 25 seconds. */
export function superChatDuration({ message }: Pick<SuperChatAlert, "message">) {
  return Math.min(25_000, 8000 + Math.max(0, Array.from(message).length - 60) * 60);
}
