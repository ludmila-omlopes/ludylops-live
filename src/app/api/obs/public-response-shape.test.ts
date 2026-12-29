import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ resolve: vi.fn(), live: vi.fn(), wheel: vi.fn() }));
vi.mock("@/lib/creators/tenant", () => ({ resolvePublicCreatorFromRequest: mocks.resolve }));
vi.mock("@/lib/streamerbot/live-status", () => ({ getStreamerbotLivestreamStatus: mocks.live }));
vi.mock("@/lib/wheel", () => ({ getWheelConfig: mocks.wheel }));

import { DEFAULT_CREATOR_ID, DEFAULT_CREATOR_MODULES } from "@/lib/creators/defaults";
import { GET as getLiveStatus } from "./live-status/route";
import { GET as getWheel } from "./wheel/current/route";

const ADMIN_EMAIL = "admin@example.com";
const wheel = { title: "Roleta", spinDurationMs: 5200, resultHoldSeconds: 30, options: [], updatedAt: "2026-12-22T21:37:51.141Z", lastSpin: null };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.resolve.mockResolvedValue({ creator: { id: DEFAULT_CREATOR_ID, status: "active" }, modules: structuredClone(DEFAULT_CREATOR_MODULES) });
});

describe("public OBS responses", () => {
  it.each([true, false])("returns only the live flag when it is %s", async (isLive) => {
    mocks.live.mockResolvedValue({ isLive, source: "manual", manualOverride: { isLive, updatedAt: wheel.updatedAt, updatedBy: ADMIN_EMAIL } });
    const response = await getLiveStatus(new Request("https://ludylops.live/api/obs/live-status"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, data: { isLive } });
  });

  it("returns only the wheel fields the overlay draws", async () => {
    mocks.wheel.mockResolvedValue({ ...wheel, updatedBy: ADMIN_EMAIL });
    const response = await getWheel(new Request("https://ludylops.live/api/obs/wheel/current"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, data: wheel });
  });
});
