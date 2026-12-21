import { describe, expect, it } from "vitest";
import { superChatColors, superChatDuration, superChatSchema } from "./youtube-superchats";

describe("Super Chat payload", () => {
  it("requires an id and rejects a creator in the body", () => {
    expect(superChatSchema.safeParse({}).success).toBe(false);
    expect(superChatSchema.safeParse({ messageId: "m", creatorId: "other" }).success).toBe(false);
    expect(superChatSchema.parse({ messageId: "m" })).toMatchObject({ message: "", tier: 1, avatarUrl: null });
  });
  it("shortens a long message without rejecting it or splitting an emoji", () => {
    const { message } = superChatSchema.parse({ messageId: "m", message: "🌟".repeat(600) });
    expect(Array.from(message)).toHaveLength(500);
    expect(message).toBe(`${"🌟".repeat(499)}…`);
  });
  it("turns line breaks and control characters into spaces", () => {
    expect(superChatSchema.parse({ messageId: "m", message: " Olá\r\nLudy\u0000! " }).message).toBe("Olá Ludy !");
  });
  it("only keeps avatars from YouTube CDNs", () => {
    expect(superChatSchema.parse({ messageId: "m", avatarUrl: "https://evil.test/a" }).avatarUrl).toBeNull();
    expect(superChatSchema.parse({ messageId: "m", avatarUrl: "https://yt3.ggpht.com/a" }).avatarUrl).toBe("https://yt3.ggpht.com/a");
  });
});

it("keeps every tier inside the color scale", () => {
  expect(superChatColors(0)).toEqual(superChatColors(1));
  expect(superChatColors(11)).toEqual(superChatColors(7));
  expect(superChatColors(1)).not.toEqual(superChatColors(7));
});

it("gives longer messages more reading time, up to a limit", () => {
  expect(superChatDuration({ message: "Oi!" })).toBe(8000);
  expect(superChatDuration({ message: "a".repeat(160) })).toBe(14_000);
  expect(superChatDuration({ message: "a".repeat(500) })).toBe(25_000);
});
