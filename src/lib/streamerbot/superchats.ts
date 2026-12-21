import type { CreatorContext } from "@/lib/creators/context";
import { superChatSchema, type SuperChatAlert, type SuperChatBatch, type SuperChatInput } from "@/lib/youtube-superchats";
import { createYoutubeAlertFeed } from "./youtube-alert-feed";

declare global { var __youtubeSuperChatDemoAlerts: (SuperChatAlert & { creatorId: string })[] | undefined; }

const feed = createYoutubeAlertFeed({
  eventType: "youtube_super_chat",
  eventIdPrefix: "superchat",
  lockPrefix: "superchats",
  demoGlobal: "__youtubeSuperChatDemoAlerts",
  schema: superChatSchema,
  dedupeKey: payload => payload.messageId,
  toAlert: (id, receivedAt, payload): SuperChatAlert => ({ id, receivedAt, displayName: payload.displayName || "Alguém",
    amount: payload.amount, message: payload.message, tier: payload.tier, avatarUrl: payload.avatarUrl }),
});

export function receiveSuperChat(context: CreatorContext, input: SuperChatInput) {
  return feed.receive(context, input);
}

export function listSuperChats(context: CreatorContext, cursor?: string): Promise<SuperChatBatch> {
  return feed.list(context, cursor);
}
