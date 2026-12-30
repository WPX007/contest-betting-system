import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { prisma } from "@/lib/prisma";
import { estimateWinnings, quoteBet } from "@/lib/settlement";
import { adminDeleteMatch } from "./delete-match-service";
import { placeBet } from "./bet-service";
import { getHouseTreasuryDetails } from "./house-wallet";
import { getMarket, listMarkets, lockMarketOdds } from "./market-service";
import {
  adminClearMatchTime, adminRescheduleMatch, configureMatchPairing, listMatchSchedules,
  proposeMatchTime, scorekeeperRescheduleMatch,
} from "./match-schedule-service";
import { configurePlayoffMatch, createPlayoffMatch } from "./playoff-service";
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

it("refreshes upcoming knockout groups independently, then freezes the purchased fixtures and syncs the deadline", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date("2026-12-25T12:00:00+08:00"));
    const start = new Date("2027-01-12T18:00:00+08:00");
    await prisma.season.create({ data: {
      id: "cup", name: "cup", startsAt: new Date("2026-10-12T00:00:00+08:00"), endsAt: start,
    } });
    const addPairing = async (track: "A" | "B", slotIndex: number) => {
      const homeTeamId = `cup-${track}-${slotIndex}-home`;
      const awayTeamId = `cup-${track}-${slotIndex}-away`;
      for (const id of [homeTeamId, awayTeamId]) {
        await prisma.team.create({ data: { id, name: id, track, allianceKey: id } });
      }
      const match = await prisma.match.create({ data: {
        seasonId: "cup", weekNumber: 14, track, slotIndex, homeTeamId, awayTeamId, bestOf: 3,
      } });
      await configureMatchPairing(referee, match.id, homeTeamId, awayTeamId);
      return match;
    };
    const offerB = () => getParlayOffer("WEEKLY_B", "week-14-B");
    const offerA = () => getParlayOffer("WEEKLY_A", "week-14-A");
    const ticket = (offer: Awaited<ReturnType<typeof getParlayOffer>>) => ({
      scope: offer.scope, dayKey: offer.dayKey, idempotencyKey: crypto.randomUUID(),
      selections: offer.markets.map(({ market }) => ({ marketId: market.id, optionId: market.options[0].id })),
    });
    const first = await addPairing("B", 1);
    expect(await offerB()).toMatchObject({ waitingForPairings: true });
    for (const index of [2, 3, 4]) await addPairing("B", index);
    await createPlayoffMatch(admin.id, { ...teams, week: 14, scheduledAt: start });
    expect((await offerA()).markets).toHaveLength(0);
    const preview = await offerB();
    expect(preview.markets).toHaveLength(4);
    expect(preview.markets.every(({ market }) => market.options.length === 2 && market.status === "DRAFT")).toBe(true);
    expect(preview.waitingForPairings).toBe(false);
    await expect(getParlayOffer("WEEKLY_B", "week-14-A")).rejects.toThrow("不匹配");
    await expect(getParlayOffer("WEEKLY_B", "week-10-B")).rejects.toThrow("当前周");
    await configureMatchPairing(admin, first.id, first.awayTeamId, first.homeTeamId);
    const updated = await offerB();
    expect(updated.markets[0].market.match.homeTeamId).toBe(first.awayTeamId);
    const before = await balance("other");
    await expect(joinParlay("other", ticket(preview))).rejects.toThrow("选项无效");
    await expect(joinParlay("other", { ...ticket(updated), selections: ticket(updated).selections.slice(1) })).rejects.toThrow("全部比赛");
    expect(await balance("other")).toBe(before);
    expect((await getHouseTreasuryDetails()).parlayRounds.filter((round) => round.dayKey === "week-14-B"))
      .toMatchObject([{ marketCount: 4, entryCount: 0 }]);
    const { entry } = await joinParlay("other", ticket(updated));
    expect(entry.legs).toHaveLength(4);
    expect(await balance("other")).toBe(before - updated.ticketStake);
    await expect(configureMatchPairing(admin, first.id, first.homeTeamId, first.awayTeamId)).rejects.toThrow("过关订单");
    await scorekeeperRescheduleMatch(referee, first.id, start);
    expect(await offerB()).toMatchObject({ id: entry.roundId, closesAt: start, _count: { entries: 1 } });
    await addPairing("A", 1);
    await addPairing("A", 2);
    const otherGroup = await offerA();
    expect(otherGroup.markets).toHaveLength(2);
    expect((await joinParlay("other", ticket(otherGroup))).entry.legs).toHaveLength(2);
    expect((await offerB()).markets).toHaveLength(4);
    expect((await getParlayOffer("WEEKLY_B", "week-15-B")).markets).toHaveLength(0);
    expect((await getHouseTreasuryDetails()).parlayRounds.filter((round) => round.dayKey === "week-14-B"))
      .toMatchObject([{ marketCount: 4, entryCount: 1 }]);
    const current = await prisma.match.findUniqueOrThrow({ where: { id: first.id } });
    await adminDeleteMatch(admin.id, first.id, current.updatedAt.toISOString());
    const partial = await offerB();
    expect(partial.markets).toHaveLength(3);
    expect(partial.waitingForPairings).toBe(true);
    await expect(joinParlay("other", ticket(partial))).rejects.toThrow("尚未设置完整");
    const replacement = await prisma.match.findFirstOrThrow({
      where: { seasonId: "cup", weekNumber: 14, track: "B", slotIndex: 1 },
    });
    await configureMatchPairing(referee, replacement.id, first.homeTeamId, first.awayTeamId);
    const restored = await offerB();
    expect(restored).toMatchObject({ waitingForPairings: false, id: null });
    expect(restored.markets).toHaveLength(4);
    expect(restored.markets[0].market.matchId).toBe(replacement.id);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps BO1 bets, top-ups, liquidity and paid tickets when either role changes the start time", async () => {
  const dayKey = currentShanghaiDayKey(new Date(Date.now() + 5 * 86_400_000));
  const at = (hour: number) => new Date(`${dayKey}T${hour}:00:00+08:00`);
  const input = { ...teams, week: 11, scheduledAt: at(16) };
  const market = await createPlayoffMatch(admin.id, input);
  for (const hour of [17, 18]) await createPlayoffMatch(admin.id, { ...input, scheduledAt: at(hour) });
  const offer = await getParlayOffer("DAILY", dayKey);
  const selections = offer.markets.map(({ market }) => ({ marketId: market.id, optionId: market.options[0].id }));
  const { entry } = await joinParlay("player", { dayKey, selections, idempotencyKey: crypto.randomUUID() });
  const selection = selections.find((item) => item.marketId === market.id)!;
  for (const stake of [100, 50]) {
    await placeBet("player", { ...selection, stake, idempotencyKey: crypto.randomUUID() });
  }
  const snapshot = async () => ({
    player: await balance("player"),
    house: await balance("admin"),
    bets: await prisma.bet.findMany({ where: { marketId: market.id }, orderBy: { id: "asc" } }),
    options: await prisma.marketOption.findMany({ where: { marketId: market.id }, orderBy: { id: "asc" } }),
    ticket: await prisma.parlayEntry.findUniqueOrThrow({ where: { id: entry.id }, include: { legs: true } }),
    ledger: await prisma.ledgerEntry.count(),
  });
  const before = await snapshot();
  expect(before.bets).toHaveLength(2);
  await adminRescheduleMatch(admin.id, market.matchId, at(19));
  expect((await getParlayOffer("DAILY", dayKey)).closesAt).toEqual(at(17));
  expect(await configurePlayoffMatch(admin.id, market.id, { ...input, scheduledAt: at(15) })).toEqual({ refundedBets: 0 });
  expect((await getParlayOffer("DAILY", dayKey)).closesAt).toEqual(at(15));
  await scorekeeperRescheduleMatch(referee, market.matchId, at(14));
  expect(await getMarket(market.id)).toMatchObject({
    scheduledAt: at(14).toISOString(), closesAt: at(14).toISOString(), pool: 1150, state: "OPEN",
  });
  expect((await getParlayOffer("DAILY", dayKey)).closesAt).toEqual(at(14));
  await expect(configurePlayoffMatch(admin.id, market.id, { ...input, homeTeamId: "away", awayTeamId: "home" }))
    .rejects.toThrow("不能更换队伍");
  expect(await snapshot()).toEqual(before);
});

it("preserves a BO1 stake across a week change but refunds it on a team change", async () => {
  const input = { ...teams, week: 11, scheduledAt };
  const market = await createPlayoffMatch(admin.id, input);
  const before = await balance("other");
  const optionId = (await getMarket(market.id))!.options[0].id;
  await placeBet("other", { marketId: market.id, optionId, stake: 100, idempotencyKey: crypto.randomUUID() });
  const moved = { ...input, week: 12, scheduledAt: new Date(scheduledAt.getTime() + 7 * 86_400_000) };
  expect(await configurePlayoffMatch(admin.id, market.id, moved)).toEqual({ refundedBets: 0 });
  expect(await getMarket(market.id)).toMatchObject({ week: 12, pool: 1100 });
  expect(await balance("other")).toBe(before - 100);
  expect(await configurePlayoffMatch(admin.id, market.id, { ...moved, homeTeamId: "away", awayTeamId: "home" }))
    .toEqual({ refundedBets: 1 });
  expect(await balance("other")).toBe(before);
});

it("quotes, accepts and pays the same stake with the latest saved split and both injected pools", async () => {
  const save = (after: object, seconds: number) => prisma.auditLog.create({ data: {
    actorId: admin.id, action: "SYSTEM_SETTINGS", target: "default", after: JSON.stringify(after),
    createdAt: new Date(Date.now() + seconds * 1000),
  } });
  await save({ ratios: { returnPercent: 10, prizePercent: 85, recoveryPercent: 5 } }, 1);
  const market = await createPlayoffMatch(admin.id, { ...teams, week: 11, scheduledAt });
  const initial = (await getMarket(market.id))!;
  expect(initial.settlementRatios).toEqual({ returnRatioBps: 1000, prizeRatioBps: 8500 });
  await save({ ratios: { returnPercent: 12.5, prizePercent: 80, recoveryPercent: 7.5 } }, 2);
  await save({ marketOpeningStake: 300 }, 3);
  const view = (await listMarkets()).find((item) => item.id === market.id)!;
  expect(view.settlementRatios).toEqual({ returnRatioBps: 1250, prizeRatioBps: 8000 });
  const home = view.options[0];
  const input = { marketId: market.id, optionId: home.id, stake: 101, idempotencyKey: crypto.randomUUID() };
  const before = await balance("player");
  await expect(placeBet("player", { ...input, settlementRatios: initial.settlementRatios })).rejects.toThrow("结算比例已更新");
  expect(await balance("player")).toBe(before);
  const preview = quoteBet(view.pool, home.amount, input.stake, view.settlementRatios);
  expect(preview).toMatchObject({ returnedStake: 12, prize: 147, payout: 159 });
  const { bet } = await placeBet("player", { ...input, settlementRatios: view.settlementRatios });
  expect(bet.acceptedOddsBps).toBe(preview.oddsBps);
  expect((await getMarket(market.id))!.options[0].oddsBps).toBe(preview.oddsBps);
  await prisma.market.update({ where: { id: market.id }, data: { status: "CLOSED" } });
  await settleMarket({ marketId: market.id, homeScore: 1, awayScore: 0 });
  expect(await balance("player")).toBe(before - input.stake + preview.payout);
  await save({ ratios: { returnPercent: 20, prizePercent: 75, recoveryPercent: 5 } }, 4);
  expect((await getMarket(market.id))!.settlementRatios).toEqual(view.settlementRatios);
});

it("shows only the viewer's active stakes and matches the combined payout after settlement", async () => {
  const market = await createPlayoffMatch(admin.id, { ...teams, week: 11, scheduledAt });
  const optionId = (await getMarket(market.id))!.options[0].id;
  const bet = (user: string, stake: number) => placeBet(user, {
    marketId: market.id, optionId, stake, idempotencyKey: crypto.randomUUID(),
  });
  await bet("player", 55);
  await prisma.$transaction((tx) => refundUserMarketBets(tx, "player", market.id, "test"));
  const before = await balance("player");
  await bet("player", 101);
  await bet("other", 200);
  await bet("player", 103);
  const view = (await listMarkets(11, "player")).find((item) => item.id === market.id)!;
  const option = view.options[0];
  expect([...option.myStakes].sort()).toEqual([101, 103]);
  expect((await getMarket(market.id, "other"))!.options[0].myStakes).toEqual([200]);
  expect((await getMarket(market.id))!.options[0].myStakes).toEqual([]);
  const projected = estimateWinnings(view.pool, option.amount, option.myStakes, view.settlementRatios, 105);
  await bet("player", 105);
  await prisma.market.update({ where: { id: market.id }, data: { status: "CLOSED" } });
  const closed = (await getMarket(market.id, "player"))!;
  expect(estimateWinnings(closed.pool, closed.options[0].amount, closed.options[0].myStakes, closed.settlementRatios))
    .toEqual(projected);
  await settleMarket({ marketId: market.id, homeScore: 1, awayScore: 0 });
  expect(await balance("player")).toBe(before + projected.net);
  expect((await getMarket(market.id, "player"))!.options[0].myStakes).toEqual([]);
});

it("pays locked odds per ticket and charges only the uncovered reward once to the house", async () => {
  await prisma.auditLog.create({ data: {
    actorId: admin.id, action: "SYSTEM_SETTINGS", target: "default", createdAt: new Date(Date.now() + 10_000),
    after: JSON.stringify({ ratios: { returnPercent: 20, prizePercent: 75, recoveryPercent: 5 } }),
  } });
  const market = await createPlayoffMatch(admin.id, { ...teams, week: 11, scheduledAt });
  const [home, away] = (await getMarket(market.id))!.options;
  const input = { marketId: market.id, odds: { [home.id]: 6.25, [away.id]: 20 }, reason: "test" };
  await expect(lockMarketOdds(admin.id, input)).rejects.toThrow("已封盘");
  for (const stake of [101, 103]) {
    await placeBet("player", { marketId: market.id, optionId: home.id, stake, idempotencyKey: crypto.randomUUID() });
  }
  await placeBet("other", { marketId: market.id, optionId: away.id, stake: 100, idempotencyKey: crypto.randomUUID() });
  await prisma.market.update({ where: { id: market.id }, data: { status: "CLOSED" } });
  const before = await getHouseTreasuryDetails();
  const house = await balance("admin");
  const winner = await balance("player");
  const loser = await balance("other");
  await lockMarketOdds(admin.id, input);
  expect(await balance("admin")).toBe(house);
  const preview = (await getMarket(market.id, "player"))!;
  const option = preview.options[0];
  expect(estimateWinnings(preview.pool, option.amount, option.myStakes, preview.settlementRatios, 0, option.manualOddsBps))
    .toEqual({ totalStake: 204, payout: 1274, net: 1070 });
  // 631 + 643 gross, less 40 in stake returns and 978 in distributable prizes.
  const settle = () => settleMarket({ marketId: market.id, homeScore: 1, awayScore: 0 });
  expect(await settle()).toMatchObject({ shortfall: 256, totalPool: 1304, settledBets: 3 });
  await expect(settle()).rejects.toThrow("已经结算");
  await expect(lockMarketOdds(admin.id, input)).rejects.toThrow("尚未结算");
  expect(await balance("player")).toBe(winner + 1274);
  expect(await balance("other")).toBe(loser + 20);
  expect(await balance("admin")).toBe(house + 15 - 256);
  const after = await getHouseTreasuryDetails();
  expect(after.marketInjection).toBe(before.marketInjection + 256);
  expect(after.marketInjections.filter((entry) => entry.reference === `manual-odds-shortfall:${market.id}`))
    .toMatchObject([{ amount: 256 }]);
  expect(await getMarket(market.id)).toMatchObject({
    pool: 1304, options: [{ oddsBps: 62500, injectedAmount: 500 }, { oddsBps: 200000, injectedAmount: 500 }],
  });
});

it("does not charge the house when the locked award fits or the locked option loses", async () => {
  for (const lockedWins of [true, false]) {
    const market = await createPlayoffMatch(admin.id, { ...teams, week: 11, scheduledAt });
    const [home, away] = (await getMarket(market.id))!.options;
    await placeBet("player", { marketId: market.id, optionId: home.id, stake: 100, idempotencyKey: crypto.randomUUID() });
    await prisma.market.update({ where: { id: market.id }, data: { status: "CLOSED" } });
    await lockMarketOdds(admin.id, {
      marketId: market.id, reason: "test", odds: lockedWins ? { [home.id]: 1.25 } : { [away.id]: 50 },
    });
    const view = (await getMarket(market.id))!;
    const before = await balance("player");
    const expected = lockedWins ? 125 : estimateWinnings(view.pool, view.options[0].amount, [100], view.settlementRatios).payout;
    expect(await settleMarket({ marketId: market.id, homeScore: 1, awayScore: 0 })).toMatchObject({ shortfall: 0 });
    expect(await balance("player")).toBe(before + expected);
    expect(await prisma.ledgerEntry.count({ where: { reference: `manual-odds-shortfall:${market.id}` } })).toBe(0);
  }
});
