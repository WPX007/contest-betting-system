import { MatchScheduleStatus, MarketStatus, UserRole } from "@/generated/prisma/enums";
import type { Prisma } from "@/generated/prisma/client";
import { REGULAR_SEASON_WEEKS } from "@/lib/fixed-schedule";
import { isKnockoutMatch, isPlayoffMatch, KNOCKOUT_BEST_OF, marketOptionLabels, marketTitleForMatch, matchFormatLabel } from "@/lib/match-format";
import { prisma } from "@/lib/prisma";
import { reverseMarketLiquidity, seedMarketOpeningLiquidity } from "@/lib/services/house-wallet";
import { refundActiveMarketBets } from "@/lib/services/settlement-service";

async function syncOpenParlayDeadlines(tx: Prisma.TransactionClient, marketId: string) {
  const rounds = await tx.parlayRound.findMany({
    where: { status: "OPEN", markets: { some: { marketId } } },
    include: { markets: { include: { market: { select: { closesAt: true } } } } },
  });
  for (const round of rounds) {
    const closesAt = new Date(Math.min(...round.markets.map((item) => item.market.closesAt.getTime())));
    if (closesAt.getTime() !== round.closesAt.getTime()) {
      await tx.parlayRound.update({ where: { id: round.id }, data: { closesAt } });
    }
  }
}

function assertFutureWeekTime(match: { weekNumber: number; bestOf: number; isPlayoff: boolean; season: { startsAt: Date } }, scheduledAt: Date) {
  if (Number.isNaN(scheduledAt.getTime()) || scheduledAt <= new Date()) throw new Error("比赛时间必须晚于当前时间");
  if (isPlayoffMatch(match)) return;
  const weekStart = new Date(match.season.startsAt.getTime() + (match.weekNumber - 1) * 7 * 86_400_000);
  if (scheduledAt < weekStart) throw new Error(`比赛时间不能早于第 ${match.weekNumber} 周开始时间，可安排在该周或之后`);
}

type ScheduleActor = { id: string; role: UserRole; teamId: string | null; isReferee: boolean };

function isScheduleAdmin(actor: ScheduleActor) {
  return actor.role === UserRole.OPS_ADMIN || actor.role === UserRole.SUPER_ADMIN;
}

export function isScheduleReferee(actor: ScheduleActor) {
  return actor.isReferee || actor.role === UserRole.SCOREKEEPER;
}

type ScheduleMatch = NonNullable<Awaited<ReturnType<typeof getScheduleMatch>>>;

function canManagePairing(actor: ScheduleActor, match: Pick<ScheduleMatch, "weekNumber" | "bestOf" | "isPlayoff">) {
  return !isPlayoffMatch(match) && (isScheduleAdmin(actor) || (isScheduleReferee(actor) && isKnockoutMatch(match)));
}

function pairingLock(match: Pick<ScheduleMatch, "slotIndex" | "status" | "markets" | "scheduleStatus">) {
  const market = match.markets[0];
  if (!match.slotIndex) return "场次数据待修复";
  if (match.status === "FINISHED" || market?.status === MarketStatus.SETTLED || market?.status === MarketStatus.VOIDED) {
    return "盘口已结算或作废，不能修改对阵";
  }
  if (match.scheduleStatus === MatchScheduleStatus.CONFIRMED) return "比赛时间已确认，不能修改对阵";
  if (market && (market._count.bets > 0 || market._count.parlayLegs > 0)) return "已有竞猜或过关订单，不能修改对阵";
  return null;
}

function scheduleView(match: ScheduleMatch, actor: ScheduleActor) {
  const isAdmin = isScheduleAdmin(actor);
  const isCaptain = actor.role === UserRole.CAPTAIN;
  const knockout = isKnockoutMatch(match);
  const playoff = isPlayoffMatch(match);
  const canEditAnyTime = isAdmin || isScheduleReferee(actor);
  const isParticipant = actor.teamId === match.homeTeamId || actor.teamId === match.awayTeamId;
  const isProposerTeam = actor.teamId === match.proposedByTeamId;
  const market = match.markets[0];
  const pairingAllowed = canManagePairing(actor, match);
  const pairingLockReason = pairingAllowed ? pairingLock(match) : null;
  return {
    id: match.id,
    matchUpdatedAt: match.updatedAt.toISOString(),
    week: match.weekNumber,
    track: match.track,
    slotIndex: match.slotIndex,
    isPlayoff: playoff,
    stageLabel: knockout ? matchFormatLabel({ stageLabel: market?.title ?? "淘汰赛" }) : null,
    home: match.homeTeam.name,
    away: match.awayTeam.name,
    homeTeamId: match.homeTeamId,
    awayTeamId: match.awayTeamId,
    scheduleStatus: match.scheduleStatus,
    proposedScheduledAt: match.proposedScheduledAt?.toISOString() ?? null,
    scheduledAt: match.scheduledAt?.toISOString() ?? null,
    proposedByTeamId: match.proposedByTeamId,
    proposedByTeamName: match.proposedByTeamId === match.homeTeamId ? match.homeTeam.name : match.proposedByTeamId === match.awayTeamId ? match.awayTeam.name : null,
    confirmedAt: match.confirmedAt?.toISOString() ?? null,
    pairingConfigured: playoff || Boolean(match.pairingConfiguredAt),
    pairingLockReason,
    marketId: market?.id ?? null,
    marketStatus: market?.status ?? null,
    canPropose: !playoff && !knockout && isCaptain && Boolean(match.pairingConfiguredAt) && isParticipant && match.scheduleStatus !== MatchScheduleStatus.CONFIRMED,
    canConfirm: !playoff && !knockout && isCaptain && isParticipant && match.scheduleStatus === MatchScheduleStatus.PROPOSED && !isProposerTeam,
    canConfigurePairing: pairingAllowed && pairingLockReason === null,
    canAdminReschedule: canEditAnyTime && (playoff || Boolean(match.pairingConfiguredAt)) && match.status !== "FINISHED" && market?.status !== MarketStatus.SETTLED && market?.status !== MarketStatus.VOIDED,
    canAdminClearTime: isAdmin && match.scheduleStatus === MatchScheduleStatus.CONFIRMED && market?.status !== MarketStatus.SETTLED && market?.status !== MarketStatus.VOIDED,
  };
}

function getScheduleMatch(matchId: string) {
  return prisma.match.findUnique({
    where: { id: matchId, status: { not: "CANCELLED" } },
    include: {
      season: true,
      homeTeam: true,
      awayTeam: true,
      markets: { include: { _count: { select: { bets: true, parlayLegs: true } } }, take: 1 },
    },
  });
}

export async function listMatchSchedules(actor: ScheduleActor) {
  const referee = isScheduleReferee(actor) && !isScheduleAdmin(actor);
  const canViewAllSchedules = isScheduleAdmin(actor) || referee;
  const records = await prisma.match.findMany({
    where: {
      ...(!referee && { isPlayoff: false }),
      status: { not: "CANCELLED" },
      ...(!canViewAllSchedules && {
        pairingConfiguredAt: { not: null },
        OR: [{ homeTeamId: actor.teamId ?? "" }, { awayTeamId: actor.teamId ?? "" }],
      }),
    },
    include: {
      season: true,
      homeTeam: true,
      awayTeam: true,
      markets: { include: { _count: { select: { bets: true, parlayLegs: true } } }, take: 1 },
    },
    orderBy: [{ weekNumber: "asc" }, { track: "asc" }, { slotIndex: "asc" }],
  });
  const schedules = records.map((match) => scheduleView(match, actor));
  if (!referee || !schedules.some((item) => item.canConfigurePairing)) return schedules;
  const teams = await prisma.team.findMany({
    select: { id: true, name: true, track: true },
    orderBy: { name: "asc" },
  });
  return schedules.map((schedule) => schedule.canConfigurePairing
    ? { ...schedule, pairingTeams: teams.filter((team) => team.track === schedule.track) }
    : schedule);
}

export async function configureMatchPairing(actor: ScheduleActor, matchId: string, homeTeamId: string, awayTeamId: string) {
  if (homeTeamId === awayTeamId) throw new Error("对阵双方不能是同一支队伍");
  return prisma.$transaction(async (tx) => {
    const match = await tx.match.findUniqueOrThrow({
      where: { id: matchId, status: { not: "CANCELLED" } },
      include: {
        season: true,
        markets: { include: { _count: { select: { bets: true, parlayLegs: true } } }, take: 1 },
      },
    });
    if (!canManagePairing(actor, match)) throw new Error("无权修改该场对阵，裁判仅可设置第 12 周起的淘汰赛对阵");
    const lock = pairingLock(match);
    if (lock) throw new Error(lock);
    const [homeTeam, awayTeam] = await Promise.all([
      tx.team.findUniqueOrThrow({ where: { id: homeTeamId } }),
      tx.team.findUniqueOrThrow({ where: { id: awayTeamId } }),
    ]);
    if (homeTeam.track !== match.track || awayTeam.track !== match.track) throw new Error("所选队伍必须与场次赛道一致");
    const duplicateTeam = await tx.match.findFirst({
      where: {
        id: { not: match.id },
        seasonId: match.seasonId,
        weekNumber: match.weekNumber,
        track: match.track,
        pairingConfiguredAt: { not: null },
        isPlayoff: false,
        status: { not: "CANCELLED" },
        OR: [
          { homeTeamId: { in: [homeTeamId, awayTeamId] } },
          { awayTeamId: { in: [homeTeamId, awayTeamId] } },
        ],
      },
    });
    if (duplicateTeam) throw new Error("所选队伍本周已被安排到其他场次");
    const market = match.markets[0];
    const knockout = isKnockoutMatch(match);
    const now = new Date();
    await tx.match.update({
      where: { id: match.id },
      data: {
        homeTeamId,
        awayTeamId,
        bestOf: knockout ? KNOCKOUT_BEST_OF : match.bestOf,
        pairingConfiguredAt: now,
        pairingConfiguredByUserId: actor.id,
        scheduledAt: null,
        scheduleStatus: MatchScheduleStatus.UNSET,
        proposedScheduledAt: null,
        proposedByUserId: null,
        proposedByTeamId: null,
        proposedAt: null,
        confirmedByUserId: null,
        confirmedAt: null,
        homeScore: null,
        awayScore: null,
      },
    });
    if (market) {
      const weekEnd = new Date(match.season.startsAt.getTime() + match.weekNumber * 7 * 86_400_000);
      await tx.market.update({
        where: { id: market.id },
        data: { status: MarketStatus.DRAFT, closesAt: weekEnd, closedAt: null },
      });
      await tx.marketOption.deleteMany({ where: { marketId: market.id } });
      await tx.marketOption.createMany({
        data: marketOptionLabels(homeTeam.name, awayTeam.name, knockout)
          .map((option) => ({ marketId: market.id, ...option })),
      });
    }
    await tx.auditLog.create({
      data: { actorId: actor.id, action: "MATCH_PAIRING_CONFIGURE", target: match.id, after: JSON.stringify({ homeTeamId, awayTeamId }) },
    });
  });
}

export async function proposeMatchTime(actor: ScheduleActor, matchId: string, scheduledAt: Date) {
  const match = await getScheduleMatch(matchId);
  if (!match) throw new Error("比赛不存在");
  if (isPlayoffMatch(match) || match.weekNumber > REGULAR_SEASON_WEEKS) throw new Error("该场比赛时间由管理员或裁判设置");
  if (actor.role !== UserRole.CAPTAIN || !actor.teamId || ![match.homeTeamId, match.awayTeamId].includes(actor.teamId)) {
    throw new Error("只有对阵双方队长可以提议比赛时间");
  }
  if (!match.pairingConfiguredAt) throw new Error("请等待管理员先设置对阵双方");
  if (match.scheduleStatus === MatchScheduleStatus.CONFIRMED) throw new Error("双方已确认时间，后续只能由管理员或裁判修改");
  assertFutureWeekTime(match, scheduledAt);
  await prisma.$transaction([
    prisma.match.update({
      where: { id: match.id, status: { not: "CANCELLED" } },
      data: {
        scheduleStatus: MatchScheduleStatus.PROPOSED,
        proposedScheduledAt: scheduledAt,
        proposedByUserId: actor.id,
        proposedByTeamId: actor.teamId,
        proposedAt: new Date(),
        confirmedByUserId: null,
        confirmedAt: null,
      },
    }),
    prisma.auditLog.create({
      data: { actorId: actor.id, action: "MATCH_TIME_PROPOSE", target: match.id, after: scheduledAt.toISOString() },
    }),
  ]);
}

export async function confirmMatchTime(actor: ScheduleActor, matchId: string) {
  return prisma.$transaction(async (tx) => {
    const match = await tx.match.findUniqueOrThrow({
      where: { id: matchId, status: { not: "CANCELLED" } },
      include: { season: true, homeTeam: true, awayTeam: true, markets: true },
    });
    if (isPlayoffMatch(match) || match.weekNumber > REGULAR_SEASON_WEEKS) throw new Error("该场比赛时间由管理员或裁判设置");
    if (actor.role !== UserRole.CAPTAIN || !actor.teamId || ![match.homeTeamId, match.awayTeamId].includes(actor.teamId)) {
      throw new Error("只有对阵双方队长可以确认比赛时间");
    }
    if (!match.pairingConfiguredAt) throw new Error("请等待管理员先设置对阵双方");
    if (match.scheduleStatus !== MatchScheduleStatus.PROPOSED || !match.proposedScheduledAt || !match.proposedByTeamId) {
      throw new Error("当前没有待确认的比赛时间");
    }
    if (match.proposedByTeamId === actor.teamId) throw new Error("提议方不能确认自己的时间，请等待另一方队长确认");
    assertFutureWeekTime(match, match.proposedScheduledAt);
    if (match.markets[0] && match.markets[0].status !== MarketStatus.DRAFT) throw new Error("该比赛已经创建盘口，不能重复确认");
    const market = match.markets[0]
      ? await tx.market.update({
          where: { id: match.markets[0].id },
          data: { status: MarketStatus.OPEN, opensAt: new Date(), closesAt: match.proposedScheduledAt, closedAt: null },
        })
      : await tx.market.create({
          data: {
            matchId: match.id,
            title: `常规赛第 ${match.weekNumber} 轮 · 系列赛结果`,
            status: MarketStatus.OPEN,
            opensAt: new Date(),
            closesAt: match.proposedScheduledAt,
            options: {
              create: [
                { label: `${match.homeTeam.name} 胜（2:0）` },
                { label: "平局（1:1）" },
                { label: `${match.awayTeam.name} 胜（0:2）` },
              ],
            },
          },
        });
    await seedMarketOpeningLiquidity(tx, market.id);
    await tx.match.update({
      where: { id: match.id },
      data: {
        scheduleStatus: MatchScheduleStatus.CONFIRMED,
        scheduledAt: match.proposedScheduledAt,
        confirmedByUserId: actor.id,
        confirmedAt: new Date(),
      },
    });
    await tx.auditLog.create({
      data: { actorId: actor.id, action: "MATCH_TIME_CONFIRM", target: match.id, after: match.proposedScheduledAt.toISOString() },
    });
    await syncOpenParlayDeadlines(tx, market.id);
    return market;
  });
}

async function rescheduleMatch(actorId: string, matchId: string, scheduledAt: Date, auditAction: string) {
  return prisma.$transaction(async (tx) => {
    const match = await tx.match.findUniqueOrThrow({
      where: { id: matchId, status: { not: "CANCELLED" } },
      include: { season: true, homeTeam: true, awayTeam: true, markets: true },
    });
    if (match.status === "FINISHED" || match.markets[0]?.status === MarketStatus.SETTLED || match.markets[0]?.status === MarketStatus.VOIDED) throw new Error("已结算或已作废比赛不能修改时间");
    const playoff = isPlayoffMatch(match);
    if (!playoff && !match.pairingConfiguredAt) throw new Error("请先设置该固定场次的对阵双方");
    const knockout = isKnockoutMatch(match);
    assertFutureWeekTime(match, scheduledAt);
    await tx.match.update({
      where: { id: match.id },
      data: {
        scheduledAt,
        bestOf: knockout ? KNOCKOUT_BEST_OF : match.bestOf,
        scheduleStatus: MatchScheduleStatus.CONFIRMED,
        proposedScheduledAt: null,
        proposedByUserId: null,
        proposedByTeamId: null,
        proposedAt: null,
        confirmedByUserId: actorId,
        confirmedAt: new Date(),
      },
    });
    let marketId: string;
    if (match.markets[0]) {
      const market = await tx.market.update({
        where: { id: match.markets[0].id },
        data: { closesAt: scheduledAt, status: MarketStatus.OPEN, opensAt: new Date(), closedAt: null },
      });
      marketId = market.id;
    } else {
      const market = await tx.market.create({
        data: {
          matchId: match.id,
          title: marketTitleForMatch(match.weekNumber, playoff),
          status: MarketStatus.OPEN,
          opensAt: new Date(),
          closesAt: scheduledAt,
          options: {
            create: marketOptionLabels(match.homeTeam.name, match.awayTeam.name, knockout || playoff),
          },
        },
      });
      marketId = market.id;
    }
    await seedMarketOpeningLiquidity(tx, marketId);
    await syncOpenParlayDeadlines(tx, marketId);
    await tx.auditLog.create({
      data: { actorId, action: auditAction, target: match.id, after: scheduledAt.toISOString() },
    });
  });
}

export async function adminRescheduleMatch(adminId: string, matchId: string, scheduledAt: Date) {
  return rescheduleMatch(adminId, matchId, scheduledAt, "MATCH_TIME_ADMIN_SET");
}

export async function scorekeeperRescheduleMatch(actor: ScheduleActor, matchId: string, scheduledAt: Date) {
  if (!isScheduleReferee(actor)) throw new Error("只有裁判可以直接修改比赛时间");
  return rescheduleMatch(actor.id, matchId, scheduledAt, "MATCH_TIME_SCOREKEEPER_SET");
}

export async function adminClearMatchTime(adminId: string, matchId: string) {
  return prisma.$transaction(async (tx) => {
    const match = await tx.match.findUniqueOrThrow({
      where: { id: matchId, status: { not: "CANCELLED" } },
      include: {
        season: true,
        markets: { include: { _count: { select: { bets: true, parlayLegs: true } } }, take: 1 },
      },
    });
    if (!match.pairingConfiguredAt) throw new Error("该场对阵尚未设置");
    if (match.scheduleStatus !== MatchScheduleStatus.CONFIRMED || !match.scheduledAt) {
      throw new Error("该场比赛没有可撤销的已确认时间");
    }
    const market = match.markets[0];
    if (market?.status === MarketStatus.SETTLED || market?.status === MarketStatus.VOIDED) {
      throw new Error("已结算或已作废比赛不能撤销时间");
    }
    const previousTime = match.scheduledAt;
    const weekEnd = new Date(match.season.startsAt.getTime() + match.weekNumber * 7 * 86_400_000);
    await tx.match.update({
      where: { id: match.id },
      data: {
        scheduledAt: null,
        scheduleStatus: MatchScheduleStatus.UNSET,
        proposedScheduledAt: null,
        proposedByUserId: null,
        proposedByTeamId: null,
        proposedAt: null,
        confirmedByUserId: null,
        confirmedAt: null,
      },
    });
    let refundedBets = 0;
    let reversedLiquidity = 0;
    if (market) {
      refundedBets = await refundActiveMarketBets(tx, market.id, "管理员撤销比赛时间，竞猜币原路退回");
      reversedLiquidity = await reverseMarketLiquidity(tx, market.id, "撤销比赛时间，退回盘口注入");
      await tx.market.update({
        where: { id: market.id },
        data: { status: MarketStatus.DRAFT, closesAt: weekEnd, closedAt: null },
      });
      await syncOpenParlayDeadlines(tx, market.id);
    }
    await tx.auditLog.create({
      data: {
        actorId: adminId,
        action: "MATCH_TIME_ADMIN_CLEAR",
        target: match.id,
        before: previousTime.toISOString(),
        after: JSON.stringify({ scheduleStatus: MatchScheduleStatus.UNSET, refundedBets, reversedLiquidity }),
      },
    });
    return { refundedBets, reversedLiquidity };
  });
}
