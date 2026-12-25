import type { Prisma } from "@/generated/prisma/client";
import { isKnockoutMatch, isPlayoffMatch, KNOCKOUT_BEST_OF, marketOptionLabels, marketTitleForMatch } from "@/lib/match-format";
import { prisma } from "@/lib/prisma";
import { reverseMarketLiquidity } from "@/lib/services/house-wallet";
import { refundActiveMarketOrders, refundStake } from "@/lib/services/settlement-service";

async function refundAffectedRounds(tx: Prisma.TransactionClient, marketIds: string[], matchup: string) {
  const rounds = await tx.parlayRound.findMany({
    where: { markets: { some: { marketId: { in: marketIds } } }, status: { not: "VOIDED" } },
    include: { entries: true },
  });
  let refundedParlays = 0;
  let refundedAmount = 0;
  for (const round of rounds) {
    if (round.status === "SETTLED") throw new Error("该对局关联的过关已结算，不能删除");
    // Every ticket covers the entire frozen round, including tickets already marked
    // LOST on an earlier leg. Release the unique period key for a corrected offer.
    await tx.parlayRound.update({
      where: { id: round.id },
      data: { status: "VOIDED", dayKey: `${round.dayKey}#void:${round.id}` },
    });
    for (const entry of round.entries) {
      if (entry.status === "REFUNDED") continue;
      if (entry.status === "WON" || entry.settledAt) throw new Error("该对局关联的过关已结算，不能删除");
      await refundStake(tx, entry, "PARLAY_REFUND", `删除对局 ${matchup}，过关门票全额退回`);
      await tx.parlayEntry.update({
        where: { id: entry.id },
        data: { status: "REFUNDED", payout: entry.stake, settledAt: new Date() },
      });
      refundedParlays++;
      refundedAmount += entry.stake;
    }
    await tx.parlayLeg.updateMany({
      where: { entry: { roundId: round.id }, status: "PENDING" },
      data: { status: "VOIDED" },
    });
  }
  return { refundedParlays, refundedAmount };
}

export async function adminDeleteMatch(adminId: string, matchId: string, expectedUpdatedAt: string) {
  return prisma.$transaction(async (tx) => {
    const match = await tx.match.findUnique({
      where: { id: matchId },
      include: { markets: true, season: true, homeTeam: true, awayTeam: true },
    });
    if (!match || match.status === "CANCELLED") throw new Error("对局不存在或已删除");
    if (match.status === "FINISHED" || match.markets.some((market) => market.status === "SETTLED")) {
      throw new Error("已结算的对局不能删除");
    }
    if (match.updatedAt.toISOString() !== expectedUpdatedAt) throw new Error("对局信息已变化，请刷新后重新确认");
    const playoff = isPlayoffMatch(match);
    if (!playoff && !match.pairingConfiguredAt) throw new Error("该场次尚未设置对阵");
    const marketIds = match.markets.map((market) => market.id);
    const matchup = `${match.homeTeam.name} vs ${match.awayTeam.name}`;
    const result = {
      refundedBets: 0,
      reversedLiquidity: 0,
      ...await refundAffectedRounds(tx, marketIds, matchup),
    };
    for (const marketId of marketIds) {
      const refund = await refundActiveMarketOrders(tx, marketId, `删除对局 ${matchup}，竞猜币全额退回`);
      result.refundedBets += refund.refundedBets;
      result.refundedAmount += refund.refundedAmount;
      result.reversedLiquidity += await reverseMarketLiquidity(tx, marketId, "删除对局，退回盘口注入");
    }
    await tx.market.updateMany({
      where: { matchId },
      data: { status: "VOIDED", closedAt: new Date() },
    });
    // Keep the original teams and option IDs for order history, never reuse them.
    await tx.match.update({
      where: { id: matchId },
      data: { status: "CANCELLED", slotIndex: null },
    });
    if (!playoff && match.slotIndex !== null) {
      const original = match.markets[0];
      const knockout = isKnockoutMatch(match);
      await tx.match.create({
        data: {
          seasonId: match.seasonId,
          weekNumber: match.weekNumber,
          track: match.track,
          slotIndex: match.slotIndex,
          bestOf: knockout ? KNOCKOUT_BEST_OF : match.bestOf,
          homeTeamId: match.homeTeamId,
          awayTeamId: match.awayTeamId,
          markets: { create: {
            title: knockout ? original?.title ?? "淘汰赛" : marketTitleForMatch(match.weekNumber, false),
            opensAt: new Date(),
            closesAt: new Date(match.season.startsAt.getTime() + match.weekNumber * 7 * 86_400_000),
            returnRatioBps: original?.returnRatioBps,
            prizeRatioBps: original?.prizeRatioBps,
            recoveryRatioBps: original?.recoveryRatioBps,
            options: { create: marketOptionLabels(match.homeTeam.name, match.awayTeam.name, knockout) },
          } },
        },
      });
    }
    await tx.auditLog.create({
      data: {
        actorId: adminId, action: "MATCH_DELETE", target: matchId,
        before: JSON.stringify({ matchup, marketIds, slotIndex: match.slotIndex, scheduledAt: match.scheduledAt }),
        after: JSON.stringify(result),
      },
    });
    return result;
  }, { timeout: 30_000 });
}
