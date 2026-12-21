// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const navigation = vi.hoisted(() => ({ query: "" }));
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(navigation.query) }));
import { ObsSuperChatOverlay } from "./obs-super-chat-overlay";
import type { SuperChatAlert } from "@/lib/youtube-superchats";

let root: Root, container: HTMLDivElement;
let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
const chat = (n: number, patch: Partial<SuperChatAlert> = {}): SuperChatAlert => ({ id: n.toString(16).padStart(64, "0"), receivedAt: "2026-12-21T12:00:00.000Z",
  displayName: `Pessoa ${n}`, amount: "R$ 10,00", message: `Mensagem ${n}`, tier: 3, avatarUrl: "https://yt3.ggpht.com/avatar", ...patch });
const batch = (alerts: SuperChatAlert[], n = 9) => Response.json({ ok: true, data: { alerts, cursor: `${chat(n).receivedAt}|${chat(n).id}` } });
const mount = async () => { await act(async () => root.render(createElement(ObsSuperChatOverlay, { creatorSlug: "ludylops" }))); };
const advance = async (ms: number) => { await act(async () => vi.advanceTimersByTimeAsync(ms)); };
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-21T12:00:10Z")); navigation.query = "";
  sessionStorage.clear(); Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => batch([]));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("Super Chat overlay", () => {
  it("shows sender, amount, message and avatar, one alert at a time", async () => {
    fetchMock.mockResolvedValueOnce(batch([chat(1), chat(2)]));
    await mount();
    for (const text of ["Pessoa 1", "R$ 10,00", "Mensagem 1"]) expect(container.textContent).toContain(text);
    expect(container.textContent).not.toContain("Pessoa 2");
    expect(container.querySelector("img")?.getAttribute("src")).toBe(chat(1).avatarUrl);
    await advance(8000); expect(container.textContent).toContain("Pessoa 2");
    await advance(8000); expect(container.textContent).toBe("");
    expect(String(fetchMock.mock.calls[0][0])).toContain("/api/obs/superchats/current?creator=ludylops");
  });
  it("keeps long messages on screen longer without stretching the next one", async () => {
    fetchMock.mockResolvedValueOnce(batch([chat(1, { message: "a".repeat(160) }), chat(2)]));
    await mount(); await advance(13_999); expect(container.textContent).toContain("Pessoa 1");
    await advance(1); expect(container.textContent).toContain("Pessoa 2");
    await advance(8000); expect(container.textContent).toBe("");
  });
  it("respects a fixed duration from the link", async () => {
    navigation.query = "duration=5000";
    fetchMock.mockResolvedValueOnce(batch([chat(1, { message: "a".repeat(300) })]));
    await mount(); await advance(5000); expect(container.textContent).toBe("");
  });
  it("renders the message as text, never as markup", async () => {
    fetchMock.mockResolvedValueOnce(batch([chat(1, { message: "<b>oi</b><script>x</script>" })]));
    await mount(); expect(container.querySelector("b, script")).toBeNull(); expect(container.textContent).toContain("<b>oi</b>");
  });
  it("still shows a Super Chat without message or avatar", async () => {
    fetchMock.mockResolvedValueOnce(batch([chat(1, { message: "", avatarUrl: null })]));
    await mount(); expect(container.querySelector("img")).toBeNull(); expect(container.textContent).toBe("Pessoa 1R$ 10,00");
  });
  it("previews layout without network calls", async () => {
    navigation.query = "demo=1"; await mount(); await advance(30_000);
    expect(container.textContent).toContain("Teste de Super Chat"); expect(fetchMock).not.toHaveBeenCalled();
  });
});
