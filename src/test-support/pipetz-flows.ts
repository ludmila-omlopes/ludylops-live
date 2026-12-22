import { randomUUID } from "node:crypto";
import { eq, like, sql } from "drizzle-orm";
import { expect } from "vitest";
import { POST as createBetRoute } from "@/app/api/admin/bets/route";
import { POST as cancelBetRoute } from "@/app/api/admin/bets/[id]/cancel/route";
import { POST as lockBetRoute } from "@/app/api/admin/bets/[id]/lock/route";
import { POST as resolveBetRoute } from "@/app/api/admin/bets/[id]/resolve/route";
import { POST as adjustRoute } from "@/app/api/admin/viewers/[id]/adjust-balance/route";
import { POST as claimRoute } from "@/app/api/internal/bridge/[redemptionId]/claim/route";
import { POST as completeRoute } from "@/app/api/internal/bridge/[redemptionId]/complete/route";
import { POST as failRoute } from "@/app/api/internal/bridge/[redemptionId]/fail/route";
import { POST as pullRoute } from "@/app/api/internal/bridge/pull/route";
import { POST as chatBetRoute } from "@/app/api/internal/streamerbot/bets/place/route";
import { POST as eventRoute } from "@/app/api/internal/streamerbot/events/route";
import { POST as chatBalanceRoute } from "@/app/api/internal/streamerbot/points/route";
import { GET as balanceRoute } from "@/app/api/me/balance/route";
import { POST as webBetRoute } from "@/app/api/me/bets/[betId]/route";
import { POST as redeemRoute } from "@/app/api/me/redeem/route";
import { betEntries, betOptions, bets, catalogItems, liveLikeGoalRewards, liveLikeGoals, pointLedger, redemptions, streamerbotEventLog, users, viewerBalances } from "@/lib/db/schema";
import { buildSignature } from "@/lib/streamerbot/security";
import type { FlowDatabase } from "./flow-database";

export const FLOW_SECRETS = { streamerbot: "flow-streamerbot-secret", bridge: "flow-bridge-secret" };
export const FLOW_ADMIN_EMAIL = "admin@example.com";
const ORIGIN = "https://ludylops.live";

type Reply = { status: number; body: { ok: boolean; data?: Record<string, unknown>; error?: string; replyMessage?: string } };
type Session = { user: { email: string; activeViewerId?: string; isLinked?: boolean } } | null;

/**
 * Drives the pipetz flows through the same HTTP handlers the site, the chat and the bridge use.
 * Only the login and the database connection are replaced by the test.
 */
export function pipetzFlows(database: () => FlowDatabase, signInAs: (session: Session) => void) {
  const read = async (response: Response): Promise<Reply> => ({ status: response.status, body: await response.json() });
  const site = (path: string, body?: unknown) => new Request(`${ORIGIN}${path}`, body === undefined
    ? { headers: { origin: ORIGIN } }
    : { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify(body) });
  const signed = (path: string, body: unknown, secret: string) => {
    const raw = JSON.stringify(body);
    const timestamp = `${Date.now()}`;
    return new Request(`${ORIGIN}${path}`, { method: "POST", body: raw,
      headers: { "x-timestamp": timestamp, "x-signature": buildSignature({ body: raw, timestamp, secret }) } });
  };
  const asAdmin = () => signInAs({ user: { email: FLOW_ADMIN_EMAIL } });
  const asViewer = (viewerId: string) => signInAs({ user: { email: `${viewerId}@example.com`, activeViewerId: viewerId, isLinked: true } });
  const id = (value: string) => ({ params: Promise.resolve({ id: value }) });
  const redemption = (value: string) => ({ params: Promise.resolve({ redemptionId: value }) });

  const flows = {
    /** A viewer already linked to the chat, with a starting balance recorded in the statement. */
    async viewer(name: string, pipetz = 0) {
      await database().insert(users).values({ id: name, youtubeChannelId: `UC-${name}`, youtubeDisplayName: name, isLinked: true });
      if (pipetz) await flows.adjust(name, pipetz);
      return name;
    },
    async item(name: string, cost: number, extra: Partial<typeof catalogItems.$inferInsert> = {}) {
      await database().insert(catalogItems).values({ id: name, slug: name, name, description: name, type: "generic_streamerbot_action", cost, streamerbotActionRef: "teste", ...extra });
      return name;
    },
    async adjust(viewerId: string, amount: number) {
      asAdmin();
      return read(await adjustRoute(site("/api/admin/viewers/x/adjust-balance", { amount, reason: "Teste" }), id(viewerId)));
    },
    event: async (event: Record<string, unknown>) => read(await eventRoute(signed("/api/internal/streamerbot/events",
      { eventId: randomUUID(), occurredAt: new Date().toISOString(), payload: { isLive: true }, ...event }, FLOW_SECRETS.streamerbot))),
    async webBalance(viewerId: string) { asViewer(viewerId); return read(await balanceRoute(site("/api/me/balance"))); },
    chatBalance: async (viewerId: string) => read(await chatBalanceRoute(signed("/api/internal/streamerbot/points",
      { viewerExternalId: `UC-${viewerId}`, youtubeDisplayName: viewerId }, FLOW_SECRETS.streamerbot))),
    async openBet(options = ["Sim", "Não"]) {
      asAdmin();
      const reply = await read(await createBetRoute(site("/api/admin/bets",
        { question: "Vai passar do chefe?", closesAt: new Date(Date.now() + 3_600_000).toISOString(), options })));
      expect(reply.status).toBe(201);
      const bet = reply.body.data as { id: string; options: { id: string }[] };
      return { id: bet.id, options: bet.options.map((option) => option.id) };
    },
    async webBet(viewerId: string, betId: string, optionId: string, amount: number) {
      asViewer(viewerId);
      return read(await webBetRoute(site("/api/me/bets/x", { optionId, amount }), { params: Promise.resolve({ betId }) }));
    },
    chatBet: async (viewerId: string, optionIndex: number, amount: number) => read(await chatBetRoute(signed("/api/internal/streamerbot/bets/place",
      { viewerExternalId: `UC-${viewerId}`, youtubeDisplayName: viewerId, optionIndex, amount }, FLOW_SECRETS.streamerbot))),
    async lockBet(betId: string) { asAdmin(); return read(await lockBetRoute(site("/api/admin/bets/x/lock", {}), id(betId))); },
    async resolveBet(betId: string, winningOptionId: string) { asAdmin(); return read(await resolveBetRoute(site("/api/admin/bets/x/resolve", { winningOptionId }), id(betId))); },
    async cancelBet(betId: string) { asAdmin(); return read(await cancelBetRoute(site("/api/admin/bets/x/cancel", {}), id(betId))); },
    async redeem(viewerId: string, itemId: string) { asViewer(viewerId); return read(await redeemRoute(site("/api/me/redeem", { itemId }))); },
    bridgePull: async () => read(await pullRoute(signed("/api/internal/bridge/pull", {}, FLOW_SECRETS.bridge))),
    bridgeClaim: async (value: string) => read(await claimRoute(signed("/api/internal/bridge/x/claim", { bridgeId: "pc" }, FLOW_SECRETS.bridge), redemption(value))),
    bridgeComplete: async (value: string) => read(await completeRoute(signed("/api/internal/bridge/x/complete", { bridgeId: "pc" }, FLOW_SECRETS.bridge), redemption(value))),
    bridgeFail: async (value: string) => read(await failRoute(signed("/api/internal/bridge/x/fail", { bridgeId: "pc", failureReason: "OBS fechado" }, FLOW_SECRETS.bridge), redemption(value))),

    async balance(viewerId: string) {
      const [row] = await database().select().from(viewerBalances).where(eq(viewerBalances.viewerId, viewerId));
      return row?.currentBalance ?? 0;
    },
    async statement(viewerId: string) {
      const rows = await database().select({ kind: pointLedger.kind, amount: pointLedger.amount }).from(pointLedger)
        .where(eq(pointLedger.viewerId, viewerId)).orderBy(pointLedger.createdAt);
      return rows.map((row) => `${row.kind} ${row.amount}`);
    },
    /** The rule every flow must keep: no negative balance, and each balance equals the sum of its statement. */
    async expectBooksToBalance() {
      const { rows } = await database().execute(sql`
        SELECT b.viewer_id, b.current_balance, coalesce(sum(l.amount), 0)::int AS statement
        FROM viewer_balances b LEFT JOIN point_ledger l ON l.viewer_id = b.viewer_id
        GROUP BY b.viewer_id HAVING b.current_balance <> coalesce(sum(l.amount), 0) OR b.current_balance < 0`);
      expect(rows).toEqual([]);
    },
    async clear() {
// Children first. TRUNCATE ... CASCADE would also empty the communities, which reference users.
      for (const table of [liveLikeGoalRewards, liveLikeGoals, streamerbotEventLog, redemptions, betEntries, betOptions, bets, pointLedger, viewerBalances, catalogItems])
        await database().delete(table);
      await database().delete(users).where(like(users.youtubeChannelId, "UC-%"));
    },
  };
  return flows;
}
