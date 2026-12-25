import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { prisma } from "@/lib/prisma";
import { adminDeleteMatch } from "./delete-match-service";
import { placeBet } from "./bet-service";
import { getMarket, listMarkets } from "./market-service";
import {
  adminClearMatchTime, adminRescheduleMatch, configureMatchPairing, listMatchSchedules,
  proposeMatchTime, scorekeeperRescheduleMatch,
} from "./match-schedule-service";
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
const referee = { id: "referee", role: "PLAYER" as const, teamId: null, isReferee: true };
const scorekeeper = { id: "scorekeeper", role: "SCOREKEEPER" as const, teamId: null, isReferee: false };
const player = { id: "player", role: "PLAYER" as const, teamId: null, isReferee: false };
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
  for (const actor of [referee, scorekeeper]) {
    await prisma.user.create({ data: { ...actor, username: actor.id, name: actor.id, passwordHash: "unused" } });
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
  const schedules = (await listMatchSchedules(admin)).filter((match) => match?.week === 1);
  expect(schedules).toHaveLength(1);
  expect(schedules[0]).toMatchObject({ slotIndex: 1, pairingConfigured: false, canConfigurePairing: true });
  expect(await getMarket(market.id)).toBeNull();
  await configureMatchPairing(admin, schedules[0]!.id, "away", "home");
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

it("opens BO3 with two 500-coin pools once, reverses on schedule removal and validates settlement", async () => {
  const start = new Date(Date.now() + 80 * 86_400_000);
  const match = await prisma.match.create({ data: {
    ...teams, seasonId: "season", weekNumber: 12, slotIndex: 1, bestOf: 0,
    markets: { create: { title: "胜者组 W1", opensAt: new Date(), closesAt: start } },
  }, include: { markets: true } });
  const marketId = match.markets[0].id;
  const initialBalance = await balance("admin");
  await configureMatchPairing(admin, match.id, "home", "away");
  expect(await prisma.match.findUnique({ where: { id: match.id } })).toMatchObject({ bestOf: 3, scheduledAt: null });
  expect(await getMarket(marketId)).toMatchObject({ state: "DRAFT", pool: 0 });
  expect(await balance("admin")).toBe(initialBalance);

  await adminRescheduleMatch(admin.id, match.id, start);
  await adminRescheduleMatch(admin.id, match.id, new Date(start.getTime() + 60_000));
  expect(await getMarket(marketId)).toMatchObject({
    state: "OPEN", bestOf: 3, pool: 1000,
    options: [{ key: "home", injectedAmount: 500 }, { key: "away", injectedAmount: 500 }],
  });
  expect(await balance("admin")).toBe(initialBalance - 1000);
  expect(await prisma.ledgerEntry.count({ where: { reference: { startsWith: `market-opening-seed:${marketId}:` } } })).toBe(1);
  await adminClearMatchTime(admin.id, match.id);
  expect(await balance("admin")).toBe(initialBalance);
  expect(await getMarket(marketId)).toMatchObject({ state: "DRAFT", pool: 0 });

  await adminRescheduleMatch(admin.id, match.id, start);
  expect(await balance("admin")).toBe(initialBalance - 1000);
  await prisma.market.update({ where: { id: marketId }, data: { status: "CLOSED" } });
  await expect(settleMarket({ marketId, homeScore: 1, awayScore: 0 })).rejects.toThrow("BO3");
  await expect(settleMarket({ marketId, homeScore: 1, awayScore: 2 })).resolves.toMatchObject({ totalPool: 1000 });
});

it("allows referees to move BO1 time only, retaining teams, bets and opening pools", async () => {
  const market = await createPlayoffMatch(admin.id, { ...teams, week: 13, scheduledAt });
  const view = (await getMarket(market.id))!;
  await placeBet("player", { marketId: market.id, optionId: view.options[0].id, stake: 100, idempotencyKey: crypto.randomUUID() });
  const newTime = new Date(scheduledAt.getTime() + 60_000);
  const row = (await listMatchSchedules(referee)).find((item) => item.id === market.matchId);
  expect(row).toMatchObject({ isPlayoff: true, stageLabel: null, canConfigurePairing: false, canAdminReschedule: true, canAdminClearTime: false });
  expect((await listMatchSchedules({ ...player, teamId: "home" })).some((item) => item.id === market.matchId)).toBe(false);
  await expect(configureMatchPairing(referee, market.matchId, "away", "home")).rejects.toThrow("无权");
  await expect(scorekeeperRescheduleMatch(player, market.matchId, newTime)).rejects.toThrow("只有裁判");
  await expect(proposeMatchTime({ ...player, role: "CAPTAIN", teamId: "home" }, market.matchId, newTime)).rejects.toThrow("管理员或裁判");
  await scorekeeperRescheduleMatch(referee, market.matchId, newTime);
  expect(await getMarket(market.id)).toMatchObject({
    ...teams, bestOf: 1, scheduledAt: newTime.toISOString(), closesAt: newTime.toISOString(), pool: 1100,
    options: [{ injectedAmount: 500 }, { injectedAmount: 500 }],
  });
  await prisma.market.update({ where: { id: market.id }, data: { status: "CLOSED" } });
  await settleMarket({ marketId: market.id, homeScore: 1, awayScore: 0 });
  await expect(scorekeeperRescheduleMatch(referee, market.matchId, scheduledAt)).rejects.toThrow("已结算");
});

it("limits referee pairing edits to unlocked knockout slots from week 12", async () => {
  const start = new Date(Date.now() + 90 * 86_400_000);
  for (const id of ["b1", "b2"]) {
    await prisma.team.create({ data: { id, name: id, track: "B", allianceKey: id } });
  }
  for (const weekNumber of [11, 12, 13]) {
    const match = await prisma.match.create({ data: {
      track: "B", homeTeamId: "b1", awayTeamId: "b2", seasonId: "season", weekNumber, slotIndex: 2, bestOf: 2, pairingConfiguredAt: new Date(),
    } });
    const actor = weekNumber === 13 ? scorekeeper : referee;
    const row = (await listMatchSchedules(actor)).find((item) => item.id === match.id);
    if (weekNumber === 11) {
      expect(row).toMatchObject({ canConfigurePairing: false, canAdminReschedule: true });
      await expect(configureMatchPairing(actor, match.id, "b2", "b1")).rejects.toThrow("无权");
      continue;
    }
    expect(row).toMatchObject({ canConfigurePairing: true, pairingTeams: [{ id: "b1" }, { id: "b2" }] });
    await expect(configureMatchPairing(player, match.id, "b2", "b1")).rejects.toThrow("无权");
    await expect(configureMatchPairing(actor, match.id, "home", "away")).rejects.toThrow("赛道一致");
    await configureMatchPairing(actor, match.id, "b2", "b1");
    await scorekeeperRescheduleMatch(actor, match.id, start);
    await scorekeeperRescheduleMatch(actor, match.id, new Date(start.getTime() + 60_000));
    const updated = (await listMatchSchedules(actor)).find((item) => item.id === match.id)!;
    expect(updated).toMatchObject({
      homeTeamId: "b2", awayTeamId: "b1", canAdminClearTime: false, canConfigurePairing: false, canAdminReschedule: true,
    });
    expect(await getMarket(updated.marketId!)).toMatchObject({ bestOf: 3, pool: 1000, options: [{ injectedAmount: 500 }, { injectedAmount: 500 }] });
    await expect(configureMatchPairing(actor, match.id, "b1", "b2")).rejects.toThrow("时间已确认");
  }
});
