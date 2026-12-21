import { afterEach, expect, it, vi } from "vitest";
vi.mock("@/lib/db/client", () => ({ getDb: () => null }));
vi.mock("@/lib/env", () => ({ isDemoMode: true }));
afterEach(() => { delete globalThis.__youtubeSuperChatDemoAlerts; delete globalThis.__youtubeStickerDemoAlerts; vi.resetModules(); });

it("delivers Super Chats per creator, deduplicates retries and stays apart from Super Stickers", async () => {
  const chats = await import("./superchats");
  const stickers = await import("./stickers");
  const input = { messageId: "m1", displayName: "João", amount: "R$ 10,00", message: "Você é demais!", tier: 3 };
  expect(await chats.receiveSuperChat({ creatorId: "a" }, input)).toEqual({ deduped: false });
  expect(await chats.receiveSuperChat({ creatorId: "a" }, input)).toEqual({ deduped: true });
  const batch = await chats.listSuperChats({ creatorId: "a" });
  expect(batch.alerts).toEqual([expect.objectContaining({ displayName: "João", amount: "R$ 10,00", message: "Você é demais!", tier: 3 })]);
  expect(batch.alerts[0]).not.toHaveProperty("creatorId");
  expect((await chats.listSuperChats({ creatorId: "b" })).alerts).toEqual([]);
  expect((await chats.listSuperChats({ creatorId: "a" }, batch.cursor)).alerts).toEqual([]);
  expect((await stickers.listSuperStickers({ creatorId: "a" })).alerts).toEqual([]);
});
