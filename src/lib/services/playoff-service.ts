import { MatchScheduleStatus, MarketStatus, MatchStatus, Track } from "@/generated/prisma/enums";
import { isPlayoffMatch, marketOptionLabels, marketTitleForMatch, PLAYOFF_BEST_OF } from "@/lib/match-format";
import { prisma } from "@/lib/prisma";
import { reverseMarketLiquidity, seedMarketOpeningLiquidity } from "@/lib/services/house-wallet";
import { reschedulePlayoff } from "@/lib/services/market-timing";
import { refundActiveMarketBets } from "@/lib/services/settlement-service";

type PlayoffInput = {
  week: number;
  track: "A" | "B";
  homeTeamId: string;
  awayTeamId: string;
  scheduledAt: Date;
};

async function currentSeasonId() {
  const season = await prisma.season.findFirst({ orderBy: { startsAt: "desc" } });
  if (!season) throw new Error("尚未创建赛事赛季，无法设置加赛");
  return season.id;
}

function assertPlayoffTime(scheduledAt: Date) {
  if (Number.isNaN(scheduledAt.getTime())) throw new Error("请填写有效的加赛时间");
  if (scheduledAt <= new Date()) throw new Error("加赛时间必须晚于当前时间");
}

async function loadPlayoffTeams(track: "A" | "B", homeTeamId: string, awayTeamId: string) {
  if (homeTeamId === awayTeamId) throw new Error("主队和客队不能相同");
  const [home, away] = await Promise.all([
    prisma.team.findUniqueOrThrow({ where: { id: homeTeamId } }),
    prisma.team.findUniqueOrThrow({ where: { id: awayTeamId } }),
  ]);
  if (home.track !== track || away.track !== track) throw new Error("比赛队伍与赛道不一致");
  return { home, away };
}

export async function ensurePlayoffMarketOptions() {
  const matches = await prisma.match.findMany({
    where: { isPlayoff: true, status: { not: "CANCELLED" } },
    include: {
      homeTeam: true,
      awayTeam: true,
      markets: {
        include: {
          options: true,
          bets: { take: 1 },
          parlayLegs: { take: 1 },
        },
        take: 1,
      },
    },
  });
  for (const match of matches) {
    const market = match.markets[0];
    if (!market || market.options.length === 2) continue;
    if (market.status === MarketStatus.SETTLED || market.status === MarketStatus.VOIDED) continue;
    if (market.bets.length > 0 || market.parlayLegs.length > 0) continue;
    await prisma.$transaction(async (tx) => {
      await tx.marketOption.deleteMany({ where: { marketId: market.id } });
      await tx.marketOption.createMany({
        data: marketOptionLabels(match.homeTeam.name, match.awayTeam.name, true).map((option) => ({
          marketId: market.id,
          label: option.label,
        })),
      });
      await tx.market.update({
        where: { id: market.id },
        data: { title: marketTitleForMatch(match.weekNumber, true) },
      });
    });
  }
}

export async function createPlayoffMatch(adminId: string, input: PlayoffInput) {
  assertPlayoffTime(input.scheduledAt);
  const [{ home, away }, seasonId] = await Promise.all([
    loadPlayoffTeams(input.track, input.homeTeamId, input.awayTeamId),
    currentSeasonId(),
  ]);
  return prisma.$transaction(async (tx) => {
    const now = new Date();
    const match = await tx.match.create({
      data: {
        seasonId,
        homeTeamId: home.id,
        awayTeamId: away.id,
        track: input.track === "A" ? Track.A : Track.B,
        bestOf: PLAYOFF_BEST_OF,
        isPlayoff: true,
        weekNumber: input.week,
        scheduledAt: input.scheduledAt,
        scheduleStatus: MatchScheduleStatus.CONFIRMED,
        pairingConfiguredAt: now,
        pairingConfiguredByUserId: adminId,
        confirmedByUserId: adminId,
        confirmedAt: now,
        status: MatchStatus.SCHEDULED,
      },
    });
    const market = await tx.market.create({
      data: {
        matchId: match.id,
        title: marketTitleForMatch(input.week, true),
        status: MarketStatus.OPEN,
        opensAt: now,
        closesAt: input.scheduledAt,
        options: { create: marketOptionLabels(home.name, away.name, true) },
      },
    });
    await seedMarketOpeningLiquidity(tx, market.id);
    await tx.auditLog.create({
      data: { actorId: adminId, action: "PLAYOFF_CREATE", target: market.id, after: JSON.stringify(input) },
    });
    return market;
  });
}

export async function configurePlayoffMatch(adminId: string, marketId: string, input: PlayoffInput) {
  assertPlayoffTime(input.scheduledAt);
  const { home, away } = await loadPlayoffTeams(input.track, input.homeTeamId, input.awayTeamId);
  return prisma.$transaction(async (tx) => {
    const market = await tx.market.findUniqueOrThrow({
      where: { id: marketId },
      include: {
        match: true,
        options: { orderBy: { id: "asc" } },
        _count: { select: { parlayLegs: true, bets: true } },
      },
    });
    if (!isPlayoffMatch(market.match)) throw new Error("仅加赛可由管理员随时修改比赛和队伍信息");
    if (market.status === MarketStatus.SETTLED || market.status === MarketStatus.VOIDED
      || market.match.status === MatchStatus.FINISHED || market.match.status === MatchStatus.CANCELLED) {
      throw new Error("已结算或已作废的加赛不能再修改");
    }
    if (market.match.track === input.track && market.match.homeTeamId === home.id && market.match.awayTeamId === away.id) {
      const newWeek = input.week === market.match.weekNumber ? undefined : input.week;
      await reschedulePlayoff(tx, market, input.scheduledAt, adminId, "MATCH_TIME_ADMIN_SET", newWeek);
      return { refundedBets: 0 };
    }
    if (market._count.parlayLegs > 0) throw new Error("该加赛已进入过关，只能修改时间，不能更换队伍");

    const refundedBets = await refundActiveMarketBets(tx, market.id, "管理员重新设置加赛，原订单退款");
    await reverseMarketLiquidity(tx, market.id, "重新设置加赛，退回盘口注入");
    const now = new Date();
    await tx.match.update({
      where: { id: market.matchId },
      data: {
        weekNumber: input.week,
        track: input.track === "A" ? Track.A : Track.B,
        homeTeamId: home.id,
        awayTeamId: away.id,
        bestOf: PLAYOFF_BEST_OF,
        isPlayoff: true,
        scheduledAt: input.scheduledAt,
        scheduleStatus: MatchScheduleStatus.CONFIRMED,
        pairingConfiguredAt: now,
        pairingConfiguredByUserId: adminId,
        confirmedByUserId: adminId,
        confirmedAt: now,
        status: MatchStatus.SCHEDULED,
        homeScore: null,
        awayScore: null,
      },
    });
    await tx.market.update({
      where: { id: market.id },
      data: {
        title: marketTitleForMatch(input.week, true),
        status: MarketStatus.OPEN,
        opensAt: now,
        closesAt: input.scheduledAt,
        closedAt: null,
      },
    });
    const nextLabels = marketOptionLabels(home.name, away.name, true);
    if (market.options.length === 2) {
      // Keep an unchanged team's option ID even when the home and away sides swap.
      const [first, second] = market.options;
      const [homeOption, awayOption] = second.label === nextLabels[0].label || first.label === nextLabels[1].label
        ? [second, first] : [first, second];
      await tx.marketOption.update({
        where: { id: homeOption.id },
        data: { label: nextLabels[0].label, isWinner: false, manualOddsBps: null, oddsReason: null },
      });
      await tx.marketOption.update({
        where: { id: awayOption.id },
        data: { label: nextLabels[1].label, isWinner: false, manualOddsBps: null, oddsReason: null },
      });
    } else if (market._count.bets === 0) {
      await tx.marketOption.deleteMany({ where: { marketId: market.id } });
      await tx.marketOption.createMany({
        data: nextLabels.map((option) => ({ marketId: market.id, label: option.label })),
      });
    } else {
      throw new Error("该加赛已有历史订单，请新建一场加赛后再设置队伍");
    }
    await seedMarketOpeningLiquidity(tx, market.id);
    await tx.auditLog.create({
      data: {
        actorId: adminId,
        action: "PLAYOFF_CONFIGURE",
        target: market.id,
        after: JSON.stringify({ ...input, refundedBets }),
      },
    });
    return { refundedBets };
  });
}
