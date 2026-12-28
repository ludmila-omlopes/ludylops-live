import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ db: vi.fn(), auth: vi.fn() }));
vi.mock("@/lib/db/client", () => ({ getDb: state.db }));
vi.mock("@/auth", () => ({ auth: state.auth }));
vi.mock("@/lib/env", () => ({
  isDemoMode: false, isProduction: false, adminEmails: new Set(["admin@example.com"]), platformOwnerEmails: new Set(),
  env: { STREAMERBOT_SHARED_SECRET: "flow-streamerbot-secret", BRIDGE_SHARED_SECRET: "flow-bridge-secret" },
}));

import { isNull } from "drizzle-orm";
import { cancelBet, lockBet, placeBet, resolveBet } from "@/lib/db/repository";
import { movePipetzWallet } from "@/lib/db/pipetz-wallet";
import { betEntries } from "@/lib/db/schema";
import { openPostgresDatabase } from "@/test-support/flow-database";
import { pipetzFlows } from "@/test-support/pipetz-flows";

const url = process.env.MODULE_TEST_DATABASE_URL;

// Two people, or one double click, at the same moment. Needs several real connections.
describe.skipIf(!url)("pipetz under simultaneous requests on PostgreSQL", { timeout: 60_000 }, () => {
  let database: Awaited<ReturnType<typeof openPostgresDatabase>>;
  const flows = pipetzFlows(() => database.db, (session) => state.auth.mockResolvedValue(session));
  const repeat = <T,>(times: number, run: () => Promise<T>) => Promise.all(Array.from({ length: times }, run));

  beforeAll(async () => { database = await openPostgresDatabase(url!); state.db.mockReturnValue(database.db); }, 60_000);
  beforeEach(async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    await flows.clear();
  });
  afterEach(async () => { await flows.expectBooksToBalance(); vi.restoreAllMocks(); });
  afterAll(async () => { await database?.close(); });

  it("credits an event delivered several times at once only once", async () => {
    await flows.viewer("ana");
    await repeat(6, () => flows.event({ eventId: "repetido", eventType: "presence_tick", viewerExternalId: "UC-ana", amount: 5 }));
    expect(await flows.balance("ana")).toBe(5);
  });

  it("answers every copy of a first-time viewer's event and credits only one", async () => {
    const replies = await repeat(6, () => flows.event({ eventId: "repetido", eventType: "presence_tick", viewerExternalId: "UC-nova", amount: 5 }));
    expect(replies.map((reply) => reply.status)).toEqual(Array(6).fill(200));
    expect(replies.filter((reply) => reply.body.data!.balanceUpdated)).toHaveLength(1);
    expect(replies.filter((reply) => reply.body.data!.deduped)).toHaveLength(5);
  });

  it("pays the subscription bonus once when two notices arrive together", async () => {
    await flows.viewer("ana");
    await repeat(6, () => flows.event({ eventType: "channel_subscription", viewerExternalId: "UC-ana" }));
    expect(await flows.statement("ana")).toEqual(["channel_subscription 2000"]);
  });

  it("loses nothing credited while two accounts are being joined", async () => {
    await flows.viewer("antiga", 100); await flows.viewer("atual", 50);
    await Promise.all([
      ...Array.from({ length: 5 }, () => flows.event({ eventType: "presence_tick", viewerExternalId: "UC-antiga", amount: 5 })),
      database.db.transaction((tx) => movePipetzWallet(tx, "antiga", "atual")),
      ...Array.from({ length: 5 }, () => flows.event({ eventType: "presence_tick", viewerExternalId: "UC-atual", amount: 5 })),
    ]);
    expect(await flows.balance("antiga") + await flows.balance("atual")).toBe(200);
  });

  it("never spends the same pipetz twice", async () => {
    await flows.viewer("ana", 100);
    await flows.item("som", 60);
    const bet = await flows.openBet();
    await repeat(4, () => flows.redeem("ana", "som"));
    await repeat(4, () => flows.webBet("ana", bet.id, bet.options[0], 30));
    expect(await flows.balance("ana")).toBe(10);
  });

  it("never sells more than the stock", async () => {
    await flows.viewer("ana", 100); await flows.viewer("bia", 100);
    await flows.item("ultimo", 60, { stock: 1 });
    // Same signed-in viewer in each group: the session is shared by the mock.
    await repeat(2, () => flows.redeem("ana", "ultimo"));
    await flows.redeem("bia", "ultimo");
    expect(await flows.balance("ana") + await flows.balance("bia")).toBe(140);
  });

  it("returns the pipetz of a failed delivery only once", async () => {
    await flows.viewer("ana", 100);
    await flows.item("som", 60);
    const id = (await flows.redeem("ana", "som")).body.data!.id as string;
    await repeat(6, () => flows.bridgeFail(id));
    expect(await flows.balance("ana")).toBe(100);
  });

  async function lockedBet() {
    await flows.viewer("ana", 100); await flows.viewer("bia", 100);
    const bet = await flows.openBet();
    await flows.webBet("ana", bet.id, bet.options[0], 50);
    await flows.webBet("bia", bet.id, bet.options[1], 50);
    await flows.lockBet(bet.id);
    return bet;
  }

  it("pays a bet only once when the result is sent several times at once", async () => {
    const bet = await lockedBet();
    await Promise.allSettled(Array.from({ length: 6 }, () => resolveBet({ betId: bet.id, winningOptionId: bet.options[0] })));
    expect([await flows.balance("ana"), await flows.balance("bia")]).toEqual([150, 50]);
  });

  it("returns a cancelled bet only once when cancelled several times at once", async () => {
    const bet = await lockedBet();
    await Promise.allSettled(Array.from({ length: 6 }, () => cancelBet(bet.id)));
    expect([await flows.balance("ana"), await flows.balance("bia")]).toEqual([100, 100]);
  });

  it("pays or returns a bet, never both", async () => {
    const bet = await lockedBet();
    const results = await Promise.allSettled([resolveBet({ betId: bet.id, winningOptionId: bet.options[0] }), cancelBet(bet.id)]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(await flows.balance("ana") + await flows.balance("bia")).toBe(200);
  });

  it("locks a bet only once", async () => {
    await flows.viewer("ana", 100);
    const bet = await flows.openBet();
    await flows.webBet("ana", bet.id, bet.options[0], 50);
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => lockBet(bet.id)));
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  });

  it("never leaves behind a bet placed while the result is being decided", async () => {
    for (let round = 0; round < 5; round++) {
      await flows.clear();
      const names = ["ana", "bia", "caio", "duda", "eva", "fabi"];
      for (const name of names) await flows.viewer(name, 100);
      const bet = await flows.openBet();
      await flows.webBet("ana", bet.id, bet.options[0], 10);
      await Promise.allSettled([
        ...names.slice(1).map((viewerId) => placeBet({ viewerId, betId: bet.id, optionId: bet.options[1], amount: 10, source: "web" })),
        lockBet(bet.id).then(() => resolveBet({ betId: bet.id, winningOptionId: bet.options[0] })),
      ]);
      expect(await database.db.select().from(betEntries).where(isNull(betEntries.settledAt))).toEqual([]);
    }
  });
});
