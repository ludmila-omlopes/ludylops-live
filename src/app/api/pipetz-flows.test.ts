import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ db: vi.fn(), auth: vi.fn() }));
vi.mock("@/lib/db/client", () => ({ getDb: state.db }));
vi.mock("@/auth", () => ({ auth: state.auth }));
vi.mock("@/lib/env", () => ({
  isDemoMode: false, isProduction: false, adminEmails: new Set(["admin@example.com"]), platformOwnerEmails: new Set(),
  env: { STREAMERBOT_SHARED_SECRET: "flow-streamerbot-secret", BRIDGE_SHARED_SECRET: "flow-bridge-secret" },
}));

import { eq } from "drizzle-orm";
import { liveLikeGoals, pointLedger } from "@/lib/db/schema";
import { openEmbeddedDatabase } from "@/test-support/flow-database";
import { pipetzFlows } from "@/test-support/pipetz-flows";

describe("pipetz flows, from the request to the database", { timeout: 30_000 }, () => {
  let database: Awaited<ReturnType<typeof openEmbeddedDatabase>>;
  const flows = pipetzFlows(() => database.db, (session) => state.auth.mockResolvedValue(session));

  beforeAll(async () => { database = await openEmbeddedDatabase(); state.db.mockReturnValue(database.db); }, 60_000);
  beforeEach(async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    await flows.clear();
  });
  afterEach(async () => { await flows.expectBooksToBalance(); vi.restoreAllMocks(); });
  afterAll(async () => { await database?.close(); });

  describe("earning", () => {
    it("credits presence to a first-time viewer and ignores the same event sent again", async () => {
      const event = { eventId: "presenca-1", eventType: "presence_tick", viewerExternalId: "UC-nova", youtubeDisplayName: "Nova", amount: 5 };
      const first = await flows.event(event);
      expect(first).toMatchObject({ status: 200, body: { data: { viewerCreated: true, balanceUpdated: true } } });
      expect((await flows.event(event)).body.data).toMatchObject({ deduped: true, balanceUpdated: false });
      const viewerId = first.body.data!.viewerId as string;
      expect(await flows.balance(viewerId)).toBe(5);
      expect(await flows.statement(viewerId)).toEqual(["presence_tick 5"]);
    });

    it("does not credit presence outside a live", async () => {
      const viewer = await flows.viewer("ana");
      const reply = await flows.event({ eventType: "presence_tick", viewerExternalId: "UC-ana", amount: 5, payload: { isLive: false } });
      expect(reply.body.data).toMatchObject({ ignoredReason: "livestream_not_live" });
      expect(await flows.balance(viewer)).toBe(0);
    });

    it("pays the subscription bonus only once per viewer", async () => {
      const viewer = await flows.viewer("ana");
      await flows.event({ eventType: "channel_subscription", viewerExternalId: "UC-ana" });
      const again = await flows.event({ eventType: "channel_subscription", viewerExternalId: "UC-ana" });
      expect(again.body.data).toMatchObject({ ignoredReason: "subscription_already_rewarded" });
      expect(await flows.statement(viewer)).toEqual(["channel_subscription 2000"]);
    });

    /** Makes the credit fail after the event was accepted, until the returned function is called. */
    async function blockCredit(externalEventId: string) {
      await database.db.insert(pointLedger).values({ id: "ocupado", viewerId: await flows.viewer("bloqueio"), kind: "manual_adjustment", amount: 0, source: "teste", externalEventId });
      return () => database.db.delete(pointLedger).where(eq(pointLedger.id, "ocupado"));
    }

    it.each([
      ["presence_tick", 5, ["presence_tick 5"]],
      ["channel_subscription", undefined, ["channel_subscription 2000"]],
    ])("pays a %s that failed when it is sent again, and only once", async (eventType, amount, statement) => {
      const event = { eventId: "evento-1", eventType, viewerExternalId: "UC-nova", youtubeDisplayName: "Nova", amount };
      const unblock = await blockCredit("evento-1");
      expect(await flows.event(event)).toMatchObject({ status: 500, body: { ok: false } });
      await unblock();
      const retry = await flows.event(event);
      expect(retry).toMatchObject({ status: 200, body: { data: { deduped: false, balanceUpdated: true } } });
      expect((await flows.event(event)).body.data).toMatchObject({ deduped: true });
      expect(await flows.statement(retry.body.data!.viewerId as string)).toEqual(statement);
    });

    it("pays a like goal that failed when the same count is sent again, and only once", async () => {
      const viewer = await flows.viewer("ana");
      await database.db.insert(liveLikeGoals).values({ id: "meta", targetLikeCount: 100, rewardAmount: 50, isActive: true });
      const live = { isLive: true, broadcastId: "live-1" };
      await flows.event({ eventType: "presence_tick", viewerExternalId: "UC-ana", amount: 5, payload: live, occurredAt: new Date(Date.now() - 60_000).toISOString() });
      const likes = { eventId: "likes-1", eventType: "like_count_update", payload: { ...live, likeCount: 100 } };
      const unblock = await blockCredit(`likes-1:meta:${viewer}`);
      expect((await flows.event(likes)).status).toBe(500);
      await unblock();
      expect((await flows.event(likes)).body.data).toMatchObject({ deduped: false, likeGoalsPaid: 1 });
      expect((await flows.event(likes)).body.data).toMatchObject({ deduped: true });
      expect(await flows.statement(viewer)).toEqual(["presence_tick 5", "like_goal_reward 50"]);
    });

    it("refuses a malformed event as invalid, not as a failure worth sending again", async () => {
      expect((await flows.event({ eventType: "desconhecido" })).status).toBe(400);
    });

    it("credits nothing when the statement line cannot be saved", async () => {
      const viewer = await flows.viewer("ana", 10);
      await database.db.insert(pointLedger).values({ id: "ocupado", viewerId: await flows.viewer("bia"), kind: "manual_adjustment", amount: 0, source: "teste", externalEventId: "evento-1" });
      const reply = await flows.event({ eventId: "evento-1", eventType: "presence_tick", viewerExternalId: "UC-ana", amount: 5 });
      expect(reply.body.ok).toBe(false);
      expect(await flows.balance(viewer)).toBe(10);
    });

    it("pays a like goal once per live, only to who was there", async () => {
      const present = await flows.viewer("presente");
      const absent = await flows.viewer("ausente");
      await database.db.insert(liveLikeGoals).values({ id: "meta", targetLikeCount: 100, rewardAmount: 50, isActive: true });
      const live = { isLive: true, broadcastId: "live-1" };
      await flows.event({ eventType: "presence_tick", viewerExternalId: "UC-presente", amount: 5, payload: live, occurredAt: new Date(Date.now() - 60_000).toISOString() });
      const likes = (likeCount: number) => flows.event({ eventType: "like_count_update", payload: { ...live, likeCount } });
      await likes(99);
      expect(await flows.balance(present)).toBe(5);
      await likes(100);
      await likes(120);
      expect(await flows.statement(present)).toEqual(["presence_tick 5", "like_goal_reward 50"]);
      expect(await flows.balance(absent)).toBe(0);
    });

    it("shows the same balance on the site and in the chat", async () => {
      const viewer = await flows.viewer("ana", 1234);
      expect((await flows.webBalance(viewer)).body.data).toMatchObject({ currentBalance: 1234 });
      expect((await flows.chatBalance(viewer)).body.data).toMatchObject({ balance: 1234 });
    });
  });

  describe("betting", () => {
    it("takes bets from the site and the chat and splits the whole pool among the winners", async () => {
      for (const name of ["ana", "bia", "caio"]) await flows.viewer(name, 1000);
      const bet = await flows.openBet();
      expect((await flows.webBet("ana", bet.id, bet.options[0], 100)).status).toBe(201);
      expect((await flows.webBet("ana", bet.id, bet.options[0], 100)).status).toBe(201);
      expect((await flows.chatBet("bia", 1, 100)).status).toBe(200);
      expect((await flows.chatBet("caio", 2, 301)).status).toBe(200);
      expect([await flows.balance("ana"), await flows.balance("bia"), await flows.balance("caio")]).toEqual([800, 900, 699]);

      expect((await flows.lockBet(bet.id)).status).toBe(200);
      expect((await flows.resolveBet(bet.id, bet.options[0])).status).toBe(200);
      const [ana, bia, caio] = [await flows.balance("ana"), await flows.balance("bia"), await flows.balance("caio")];
      // Pool of 601 split 2 to 1: 400.67 and 200.33, and the leftover goes to the larger fraction.
      expect([ana, bia, caio]).toEqual([1201, 1100, 699]);
      expect(ana + bia + caio).toBe(3000);
    });

    it("refuses a bet above the balance, on another option, or after the bet is locked", async () => {
      await flows.viewer("ana", 100);
      const bet = await flows.openBet();
      expect(await flows.webBet("ana", bet.id, bet.options[0], 101)).toMatchObject({ status: 400, body: { error: "saldo_insuficiente" } });
      await flows.webBet("ana", bet.id, bet.options[0], 40);
      expect(await flows.webBet("ana", bet.id, bet.options[1], 10)).toMatchObject({ status: 400, body: { error: "aposta_ja_registrada" } });
      await flows.lockBet(bet.id);
      expect(await flows.webBet("ana", bet.id, bet.options[0], 10)).toMatchObject({ status: 400, body: { error: "bet_not_open" } });
      expect(await flows.statement("ana")).toEqual(["manual_adjustment 100", "bet_debit -40"]);
    });

    it("returns everything when a bet is cancelled", async () => {
      await flows.viewer("ana", 100); await flows.viewer("bia", 100);
      const bet = await flows.openBet();
      await flows.webBet("ana", bet.id, bet.options[0], 40);
      await flows.webBet("bia", bet.id, bet.options[1], 100);
      expect((await flows.cancelBet(bet.id)).status).toBe(200);
      expect([await flows.balance("ana"), await flows.balance("bia")]).toEqual([100, 100]);
    });

    it("returns everything when nobody picked the winning option", async () => {
      await flows.viewer("ana", 100); await flows.viewer("bia", 100);
      const bet = await flows.openBet(["A", "B", "C"]);
      await flows.webBet("ana", bet.id, bet.options[0], 40);
      await flows.webBet("bia", bet.id, bet.options[1], 60);
      await flows.lockBet(bet.id);
      await flows.resolveBet(bet.id, bet.options[2]);
      expect([await flows.balance("ana"), await flows.balance("bia")]).toEqual([100, 100]);
    });

    it("pays a finished bet only once, whatever is clicked next", async () => {
      await flows.viewer("ana", 100); await flows.viewer("bia", 100);
      const bet = await flows.openBet();
      await flows.webBet("ana", bet.id, bet.options[0], 50);
      await flows.webBet("bia", bet.id, bet.options[1], 50);
      await flows.lockBet(bet.id);
      await flows.resolveBet(bet.id, bet.options[0]);
      for (const reply of [await flows.resolveBet(bet.id, bet.options[1]), await flows.cancelBet(bet.id), await flows.lockBet(bet.id)])
        expect(reply).toMatchObject({ status: 400, body: { error: "bet_already_resolved" } });
      expect([await flows.balance("ana"), await flows.balance("bia")]).toEqual([150, 50]);
    });
  });

  describe("redeeming", () => {
    it("charges, delivers to the bridge and completes without returning pipetz", async () => {
      await flows.viewer("ana", 300);
      await flows.item("som", 250, { stock: 1 });
      const redeemed = await flows.redeem("ana", "som");
      expect(redeemed.status).toBe(201);
      const id = redeemed.body.data!.id as string;
      expect((await flows.bridgePull()).body.data).toMatchObject([{ id, costAtPurchase: 250 }]);
      expect((await flows.bridgeClaim(id)).body.data).toMatchObject({ status: "executing" });
      expect((await flows.bridgeClaim(id)).body.data).toBeNull();
      expect((await flows.bridgeComplete(id)).body.data).toMatchObject({ status: "completed" });
      expect((await flows.bridgeFail(id)).body.data).toMatchObject({ status: "completed" });
      expect(await flows.statement("ana")).toEqual(["manual_adjustment 300", "redemption_debit -250"]);
    });

    it("returns the pipetz once when the delivery fails", async () => {
      await flows.viewer("ana", 300);
      await flows.item("som", 250);
      const id = (await flows.redeem("ana", "som")).body.data!.id as string;
      await flows.bridgeClaim(id);
      expect((await flows.bridgeFail(id)).body.data).toMatchObject({ status: "failed" });
      await flows.bridgeFail(id);
      expect(await flows.statement("ana")).toEqual(["manual_adjustment 300", "redemption_debit -250", "redemption_refund 250"]);
    });

    it("refuses without balance, stock or cooldown and charges nothing", async () => {
      await flows.viewer("ana", 300);
      await flows.item("caro", 301); await flows.item("esgotado", 10, { stock: 0 }); await flows.item("espera", 10, { viewerCooldownSeconds: 60 });
      expect((await flows.redeem("ana", "caro")).body.error).toBe("saldo_insuficiente");
      expect((await flows.redeem("ana", "esgotado")).body.error).toBe("sem_estoque");
      expect((await flows.redeem("ana", "espera")).status).toBe(201);
      expect((await flows.redeem("ana", "espera")).body.error).toBe("cooldown_viewer");
      expect(await flows.balance("ana")).toBe(290);
    });
  });
});
