import { BetStatus, MarketStatus, ParlayRoundStatus } from "@/generated/prisma/enums";
import { Prisma } from "@/generated/prisma/client";
import { isKnockoutMatch, isPlayoffMatch, KNOCKOUT_BEST_OF } from "@/lib/match-format";
import { prisma } from "@/lib/prisma";
import { ensurePlayoffMarketOptions } from "@/lib/services/playoff-service";
import { latestRatioSettings } from "@/lib/services/settlement-ratios";
import { calculatePoolOddsBps, optionPoolAmount, type SettlementRatios } from "@/lib/settlement";

export async function closeDueMarkets(now = new Date()) {
  const due = await prisma.market.findMany({
    where: { status: MarketStatus.OPEN, closesAt: { lte: now } },
    select: { id: true },
  });
  if (due.length > 0) {
    await prisma.market.updateMany({
      where: { id: { in: due.map((market) => market.id) }, status: MarketStatus.OPEN },
      data: { status: MarketStatus.CLOSED, closedAt: now },
    });
  }
  await prisma.parlayRound.updateMany({
    where: { status: ParlayRoundStatus.OPEN, closesAt: { lte: now } },
    data: { status: ParlayRoundStatus.CLOSED },
  });
  return due.length;
}

export const marketInclude = {
  match: { include: { homeTeam: true, awayTeam: true } },
  options: {
    include: {
      bets: {
        where: { status: { in: [BetStatus.ACTIVE, BetStatus.SETTLED] as BetStatus[] } },
        select: { stake: true, userId: true, status: true },
      },
    },
    orderBy: { id: "asc" as const },
  },
} satisfies Prisma.MarketInclude;

type MarketWithDetails = Prisma.MarketGetPayload<{ include: typeof marketInclude }>;

async function getMarketRecord(id: string) {
  return prisma.market.findUnique({ where: { id, status: { not: "VOIDED" } }, include: marketInclude });
}

function formatMarketTime(date: Date) {
  const days = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
  return `${days[date.getDay()]} ${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export function marketView(market: MarketWithDetails, savedRatios: SettlementRatios | null = null, viewerId?: string) {
  const scheduledAt = market.match.scheduledAt;
  const optionKey = (option: (typeof market.options)[number]) => (
    option.id.endsWith("-home") || option.label.startsWith(market.match.homeTeam.name)
      ? "home"
      : option.id.endsWith("-draw") || option.label.includes("平局")
        ? "draw"
        : "away"
  );
  const order = { home: 0, draw: 1, away: 2 };
  const options = [...market.options].sort((first, second) => order[optionKey(first)] - order[optionKey(second)]);
  const optionTotals = options.map(optionPoolAmount);
  const pool = optionTotals.reduce((total, amount) => total + amount, 0);
  const state = market.status;
  const { returnRatioBps, prizeRatioBps } = state === MarketStatus.SETTLED ? market : savedRatios ?? market;
  const knockout = isKnockoutMatch(market.match);
  return {
    id: market.id,
    matchId: market.matchId,
    matchUpdatedAt: market.match.updatedAt.toISOString(),
    week: market.match.weekNumber,
    title: market.title,
    stageLabel: knockout ? market.title.split("（")[0] : null,
    bestOf: knockout ? KNOCKOUT_BEST_OF : market.match.bestOf,
    isPlayoff: isPlayoffMatch(market.match),
    track: market.match.track,
    home: market.match.homeTeam.name,
    away: market.match.awayTeam.name,
    homeTeamId: market.match.homeTeam.id,
    awayTeamId: market.match.awayTeam.id,
    homeAlliance: market.match.homeTeam.allianceKey,
    awayAlliance: market.match.awayTeam.allianceKey,
    scheduledAt: scheduledAt?.toISOString() ?? null,
    closesAt: market.closesAt.toISOString(),
    time: scheduledAt ? formatMarketTime(scheduledAt) : "时间待定",
    closesIn: state === MarketStatus.DRAFT
      ? knockout || isPlayoffMatch(market.match) ? "等待管理员或裁判设置比赛时间" : "等待双方队长确认比赛时间"
      : state === MarketStatus.OPEN
        ? `${formatMarketTime(market.closesAt)} 自动封盘`
        : `已于 ${formatMarketTime(market.closesAt)} 封盘`,
    pool,
    settlementRatios: { returnRatioBps, prizeRatioBps },
    state,
    score: market.match.homeScore === null || market.match.awayScore === null ? null : `${market.match.homeScore} : ${market.match.awayScore}`,
    options: options.map((option, index) => {
      const amount = optionTotals[index];
      const calculatedOddsBps = calculatePoolOddsBps(pool, amount, returnRatioBps, prizeRatioBps);
      return {
        id: option.id,
        key: optionKey(option),
        label: option.label,
        amount,
        // Keep individual stakes for per-order rounding, independent of order history pagination.
        myStakes: viewerId ? option.bets.filter((bet) => bet.userId === viewerId && bet.status === BetStatus.ACTIVE)
          .map((bet) => bet.stake) : [],
        injectedAmount: option.injectedAmount,
        manualOddsBps: option.manualOddsBps,
        oddsBps: option.manualOddsBps ?? calculatedOddsBps,
        isWinner: option.isWinner,
      };
    }),
  };
}

export async function lockMarketOdds(adminId: string, input: { marketId: string; odds: Record<string, number>; reason: string }) {
  return prisma.$transaction(async (tx) => {
    const market = await tx.market.findUniqueOrThrow({
      where: { id: input.marketId }, include: { options: true },
    });
    if (market.status !== MarketStatus.CLOSED && market.status !== MarketStatus.PENDING_REVIEW) {
      throw new Error("只能修改已封盘且尚未结算的比赛赔率");
    }
    const entries = Object.entries(input.odds);
    if (!entries.length || !input.reason.trim()) throw new Error("请填写要调整的赔率和原因");
    for (const [id, odds] of entries) {
      if (!market.options.some((option) => option.id === id)) throw new Error("赔率选项不属于该盘口");
      const manualOddsBps = Math.round(odds * 10_000);
      if (!Number.isSafeInteger(manualOddsBps) || odds < 1 || manualOddsBps > 2_147_483_647) {
        throw new Error("请输入有效赔率，最低为 1.00");
      }
      await tx.marketOption.update({
        where: { id }, data: { manualOddsBps, oddsReason: input.reason },
      });
    }
    await tx.auditLog.create({
      data: { actorId: adminId, action: "MARKET_ODDS", target: market.id, after: JSON.stringify(input) },
    });
  });
}

export async function listMarkets(week?: number, viewerId?: string) {
  await closeDueMarkets();
  await ensurePlayoffMarketOptions();
  const records = await prisma.market.findMany({
    where: {
      status: { not: MarketStatus.VOIDED },
      ...(week ? { match: { weekNumber: week } } : {}),
      OR: [
        { status: { not: MarketStatus.DRAFT } },
        { status: MarketStatus.DRAFT, match: { pairingConfiguredAt: { not: null } } },
      ],
    },
    include: marketInclude,
    orderBy: [{ match: { scheduledAt: "asc" } }, { match: { slotIndex: "asc" } }],
  });
  const ratios = await latestRatioSettings(prisma);
  return records.map((market) => marketView(market, ratios, viewerId));
}

export async function getMarket(id: string, viewerId?: string) {
  await closeDueMarkets();
  await ensurePlayoffMarketOptions();
  const record = await getMarketRecord(id);
  return record ? marketView(record, await latestRatioSettings(prisma), viewerId) : null;
}
