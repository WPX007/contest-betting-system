import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { prisma } from "@/lib/prisma";
import { adminDeleteMatch } from "./delete-match-service";
import { placeBet } from "./bet-service";
import { getMarket, listMarkets } from "./market-service";
import { adminConfigureMatchPairing, listMatchSchedules } from "./match-schedule-service";
import { createPlayoffMatch } from "./playoff-service";
import { currentShanghaiDayKey, getParlayOffer, joinParlay } from "./parlay-service";
import { refundUserMarketBets, settleMarket } from "./settlement-service";

const temp = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "contest-refund-"));
  const file = join(dir, "test.db");
  vi.stubEnv("DATABASE_URL", `file:${file}`);
  return { file, dir };
});

const admin = { id: "admin", role: "SUPER_ADMIN" as const, teamId: null, isReferee: false };
const scheduledAt = new Date(Date.now() + 86_400_000);
const teams = { track: "A" as const, homeTeamId: "home", awayTeamId: "away" };

beforeAll(async () => {
  const db = new Database(temp.file);
  const root = "prisma/migrations";
  try {
    for (const dir of readdirSync(root, { withFileTypes: true }).filter((item) => item.isDirectory()).map((item) => item.name).sort()) {
      db.exec(readFileSync(join(root, dir, "migration.sql"), "utf8"));
    }
  } finally {
    db.close();
  }
  await prisma.season.create({ data: { id: "season", name: "test", startsAt: new Date(), endsAt: scheduledAt } });
  for (const id of ["home", "away"]) {
    await prisma.team.create({ data: { id, name: id, track: "A", allianceKey: id } });
  }
  for (const id of ["admin", "player", "other"]) {
    await prisma.user.create({ data: {
      id, username: id, name: id, passwordHash: "unused", role: id === "admin" ? "SUPER_ADMIN" : "PLAYER",
      wallets: { create: { asset: "BET_COIN", balance: 10000 } },
    } });
  }
  await prisma.parlayConfig.create({ data: { id: "default", marketOpeningStake: 500, ticketStake: 100 } });
});

afterAll(async () => {
  await prisma.$disconnect();
  vi.unstubAllEnvs();
  rmSync(temp.dir, { recursive: true, force: true });
});

async function balance(userId: string) {
  return (await prisma.wallet.findUniqueOrThrow({ where: { userId_asset: { userId, asset: "BET_COIN" } } })).balance;
}

it("refunds each stake, top-up, ticket and injection once; leaves other matches intact", async () => {
  const beforeHouse = await balance("admin");
  const markets = [];
  for (let i = 0; i < 3; i++) {
    markets.push(await createPlayoffMatch(admin.id, { ...teams, week: 1, scheduledAt }));
  }
  const dayKey = currentShanghaiDayKey(scheduledAt);
  const offer = await getParlayOffer("DAILY", dayKey);
  const selections = offer.markets.map(({ market }) => ({ marketId: market.id, optionId: market.options[0].id }));
  const target = markets[0];
  const selection = selections.find((item) => item.marketId === target.id)!;
  for (const user of ["player", "other"]) {
    await joinParlay(user, { dayKey, selections, idempotencyKey: crypto.randomUUID() });
    await placeBet(user, { ...selection, stake: 100, idempotencyKey: crypto.randomUUID() });
  }
  await placeBet("player", { ...selection, stake: 50, idempotencyKey: crypto.randomUUID() });
  await prisma.market.update({ where: { id: target.id }, data: { status: "CLOSED" } });
  const version = (await getMarket(target.id))!.matchUpdatedAt;
  await expect(adminDeleteMatch(admin.id, target.matchId, "stale")).rejects.toThrow("已变化");
  expect(await balance("player")).toBe(9750);
  expect(await adminDeleteMatch(admin.id, target.matchId, version)).toEqual({
    refundedBets: 3, refundedParlays: 2, refundedAmount: 450, reversedLiquidity: 1000,
  });
  await expect(adminDeleteMatch(admin.id, target.matchId, version)).rejects.toThrow("已删除");
  expect(await balance("player")).toBe(10000);
  expect(await balance("other")).toBe(10000);
  expect(await balance("admin")).toBe(beforeHouse - 2000);
  const refunded = await prisma.bet.findMany({ where: { marketId: target.id, status: "REFUNDED" } });
  expect(refunded).toHaveLength(3);
  for (const bet of refunded) {
    expect(await prisma.ledgerEntry.findMany({ where: { reference: `bet:${bet.id}`, reason: "BET_REFUND" } }))
      .toMatchObject([{ amount: bet.stake }]);
  }
  expect(await prisma.ledgerEntry.count({ where: { reason: "PARLAY_REFUND" } })).toBe(2);
  expect(await prisma.parlayEntry.count({ where: { status: "REFUNDED" } })).toBe(2);
  expect(await getMarket(target.id)).toBeNull();
  expect((await listMarkets()).map((market) => market.id)).not.toContain(target.id);
  expect((await getParlayOffer("DAILY", dayKey)).markets).toHaveLength(2);
  await expect(placeBet("player", { ...selection, stake: 100, idempotencyKey: crypto.randomUUID() })).rejects.toThrow("不可下注");
  await expect(settleMarket({ marketId: target.id, homeScore: 1, awayScore: 0 })).rejects.toThrow();
});

it("does not refund a previously cancelled order twice", async () => {
  const market = await createPlayoffMatch(admin.id, { ...teams, week: 1, scheduledAt });
  const view = (await getMarket(market.id))!;
  await placeBet("player", { marketId: market.id, optionId: view.options[0].id, stake: 100, idempotencyKey: crypto.randomUUID() });
  await prisma.$transaction((tx) => refundUserMarketBets(tx, "player", market.id, "test"));
  expect(await adminDeleteMatch(admin.id, market.matchId, view.matchUpdatedAt))
    .toMatchObject({ refundedBets: 0, refundedParlays: 0, refundedAmount: 0 });
  expect(await balance("player")).toBe(10000);
});

it("releases a fixed slot for a different pairing and keeps the old order details", async () => {
  const match = await prisma.match.create({ data: {
    ...teams, seasonId: "season", bestOf: 2, slotIndex: 1, weekNumber: 1, pairingConfiguredAt: new Date(),
    scheduleStatus: "CONFIRMED", scheduledAt,
    markets: { create: {
      title: "regular", status: "OPEN", opensAt: new Date(), closesAt: scheduledAt,
      options: { create: { label: "home 胜（2:0）" } },
    } },
  }, include: { markets: { include: { options: true } } } });
  const market = match.markets[0];
  const { bet } = await placeBet("player", { marketId: market.id, optionId: market.options[0].id, stake: 200, idempotencyKey: crypto.randomUUID() });
  const version = match.updatedAt.toISOString();
  // A failure in the final audit write must roll back the refund and slot replacement.
  await expect(adminDeleteMatch("missing-actor", match.id, version)).rejects.toThrow();
  expect(await balance("player")).toBe(9800);
  await adminDeleteMatch(admin.id, match.id, version);
  expect(await balance("player")).toBe(10000);
  const schedules = await listMatchSchedules(admin);
  expect(schedules).toHaveLength(1);
  expect(schedules[0]).toMatchObject({ slotIndex: 1, pairingConfigured: false, canConfigurePairing: true });
  expect(await getMarket(market.id)).toBeNull();
  await adminConfigureMatchPairing(admin.id, schedules[0]!.id, "away", "home");
  expect(await prisma.bet.findUnique({ where: { id: bet.id }, include: { option: true } }))
    .toMatchObject({ status: "REFUNDED", payout: 200, option: { label: "home 胜（2:0）" } });
});

it("refuses to delete a settled match", async () => {
  const market = await createPlayoffMatch(admin.id, { ...teams, week: 1, scheduledAt });
  await prisma.market.update({ where: { id: market.id }, data: { status: "CLOSED" } });
  await settleMarket({ marketId: market.id, homeScore: 1, awayScore: 0 });
  const version = (await getMarket(market.id))!.matchUpdatedAt;
  await expect(adminDeleteMatch(admin.id, market.matchId, version)).rejects.toThrow("已结算");
  expect((await getMarket(market.id))!.state).toBe("SETTLED");
});
