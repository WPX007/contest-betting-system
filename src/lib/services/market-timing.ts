import type { Prisma } from "@/generated/prisma/client";
import { marketTitleForMatch } from "@/lib/match-format";

export async function syncOpenParlayDeadlines(tx: Prisma.TransactionClient, marketId: string) {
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

// An existing BO1 market keeps its original options, orders and liquidity across time changes.
export async function reschedulePlayoff(
  tx: Prisma.TransactionClient,
  market: { id: string; matchId: string },
  scheduledAt: Date,
  actorId: string,
  action: string,
  newWeek?: number,
) {
  await tx.match.update({
    where: { id: market.matchId },
    data: {
      ...(newWeek !== undefined && { weekNumber: newWeek }),
      scheduledAt, scheduleStatus: "CONFIRMED", confirmedByUserId: actorId, confirmedAt: new Date(),
    },
  });
  await tx.market.update({
    where: { id: market.id },
    data: {
      ...(newWeek !== undefined && { title: marketTitleForMatch(newWeek, true) }),
      closesAt: scheduledAt, status: "OPEN", closedAt: null,
    },
  });
  await syncOpenParlayDeadlines(tx, market.id);
  await tx.auditLog.create({
    data: { actorId, action, target: market.matchId, after: scheduledAt.toISOString() },
  });
}
