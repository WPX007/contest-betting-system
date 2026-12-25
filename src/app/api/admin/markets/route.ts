import { NextResponse } from "next/server";
import { z } from "zod";
import { LedgerReason, MarketStatus } from "@/generated/prisma/enums";
import { authErrorResponse, requireAdmin } from "@/lib/auth/session";
import { prisma } from "@/lib/prisma";
import { adminDeleteMatch } from "@/lib/services/delete-match-service";
import { debitHouseWallet, seedMarketOpeningLiquidity } from "@/lib/services/house-wallet";
import { listMarkets } from "@/lib/services/market-service";
import { adminClearMatchTime, adminConfigureMatchPairing, adminRescheduleMatch } from "@/lib/services/match-schedule-service";
import { configurePlayoffMatch, createPlayoffMatch } from "@/lib/services/playoff-service";
import { settleMarket } from "@/lib/services/settlement-service";

const createSchema = z.object({
  week: z.number().int().min(1).max(15),
  track: z.enum(["A", "B"]),
  homeTeamId: z.string().min(1),
  awayTeamId: z.string().min(1),
  scheduledAt: z.string().datetime(),
});

export async function GET() {
  try {
    await requireAdmin();
    return NextResponse.json({ data: await listMarkets() });
  } catch (error) {
    const authError = authErrorResponse(error);
    if (authError) return NextResponse.json({ error: authError.message }, { status: authError.status });
    return NextResponse.json({ error: "读取盘口失败" }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const admin = await requireAdmin();
    const input = createSchema.parse(await request.json());
    const market = await createPlayoffMatch(admin.id, {
      ...input,
      scheduledAt: new Date(input.scheduledAt),
    });
    return NextResponse.json({ data: market }, { status: 201 });
  } catch (error) {
    const authError = authErrorResponse(error);
    if (authError) return NextResponse.json({ error: authError.message }, { status: authError.status });
    return NextResponse.json({ error: error instanceof Error ? error.message : "创建比赛失败" }, { status: 400 });
  }
}

export async function PATCH(request: Request) {
  try {
    const admin = await requireAdmin();
    const body = await request.json();
    const action = z.string().parse(body.action);
    if (action === "DELETE_MATCH") {
      const input = z.object({ matchId: z.string().min(1), updatedAt: z.string().datetime() }).parse(body);
      return NextResponse.json({ data: await adminDeleteMatch(admin.id, input.matchId, input.updatedAt) });
    }
    if (action === "STATUS") {
      const input = z.object({
        ids: z.array(z.string().min(1)).min(1),
        status: z.enum(["OPEN", "CLOSED", "PENDING_REVIEW"]),
      }).parse(body);
      const status = input.status as MarketStatus;
      await prisma.$transaction(async (tx) => {
        const updated = await tx.market.updateMany({
          where: {
            id: { in: input.ids },
            status: { in: ["OPEN", "CLOSED", "PENDING_REVIEW"] },
            match: { scheduleStatus: "CONFIRMED", status: { not: "CANCELLED" } },
          },
          data: { status, closedAt: status === MarketStatus.OPEN ? null : new Date() },
        });
        if (updated.count !== input.ids.length) throw new Error("包含未确认、已删除或已结算的比赛，请刷新后重试");
        if (status === MarketStatus.OPEN) {
          for (const marketId of input.ids) await seedMarketOpeningLiquidity(tx, marketId);
        }
        await tx.auditLog.create({
          data: { actorId: admin.id, action: "MARKET_STATUS_BATCH", target: input.ids.join(","), after: status },
        });
      });
      return NextResponse.json({ data: { updated: input.ids.length } });
    }
    if (action === "ODDS") {
      const input = z.object({
        marketId: z.string(),
        reason: z.string().trim().min(1),
        odds: z.record(z.string(), z.number().min(1)),
      }).parse(body);
      const options = await prisma.marketOption.findMany({ where: { marketId: input.marketId } });
      await prisma.$transaction([
        ...options.filter((option) => input.odds[option.id]).map((option) => prisma.marketOption.update({
          where: { id: option.id },
          data: { manualOddsBps: Math.round(input.odds[option.id] * 10000), oddsReason: input.reason },
        })),
        prisma.auditLog.create({
          data: { actorId: admin.id, action: "MARKET_ODDS", target: input.marketId, after: JSON.stringify(input) },
        }),
      ]);
      return NextResponse.json({ data: { updated: true } });
    }
    if (action === "LIQUIDITY") {
      const input = z.object({
        marketId: z.string().min(1),
        idempotencyKey: z.string().uuid(),
        injections: z.array(z.object({
          optionId: z.string().min(1),
          amount: z.number().int().min(0),
        })).min(2).max(3),
      }).parse(body);
      const optionIds = input.injections.map((item) => item.optionId);
      if (new Set(optionIds).size !== optionIds.length) throw new Error("盘口结果不能重复");
      const total = input.injections.reduce((sum, item) => sum + item.amount, 0);
      if (total <= 0) throw new Error("注入总额必须大于 0");
      const reference = `market-injection:${input.idempotencyKey}`;
      const result = await prisma.$transaction(async (tx) => {
        const existing = await tx.ledgerEntry.findFirst({ where: { reference } });
        if (existing) return { injected: Math.abs(existing.amount), duplicated: true };
        const market = await tx.market.findUniqueOrThrow({
          where: { id: input.marketId },
          include: { options: true, match: { include: { homeTeam: true, awayTeam: true } } },
        });
        if (market.status !== MarketStatus.OPEN || market.closesAt <= new Date()) {
          throw new Error("仅可向当前未封盘比赛注入竞猜币");
        }
        if (market.options.length !== input.injections.length || optionIds.some((id) => !market.options.some((option) => option.id === id))) {
          throw new Error("盘口结果信息已变化，请刷新后重试");
        }
        for (const injection of input.injections) {
          if (injection.amount <= 0) continue;
          await tx.marketOption.update({
            where: { id: injection.optionId },
            data: { injectedAmount: { increment: injection.amount } },
          });
        }
        await debitHouseWallet(
          tx,
          total,
          LedgerReason.MARKET_INJECTION,
          reference,
          `${market.match.homeTeam.name} vs ${market.match.awayTeam.name} 盘口注入`,
        );
        await tx.auditLog.create({
          data: {
            actorId: admin.id,
            action: "MARKET_LIQUIDITY_INJECTION",
            target: market.id,
            after: JSON.stringify(input.injections),
          },
        });
        return { injected: total, duplicated: false };
      });
      return NextResponse.json({ data: result });
    }
    if (action === "SETTLE") {
      const input = z.object({
        marketId: z.string(),
        homeScore: z.number().int().min(0),
        awayScore: z.number().int().min(0),
      }).parse(body);
      const result = await settleMarket(input);
      await prisma.auditLog.create({
        data: { actorId: admin.id, action: "MARKET_SETTLE", target: input.marketId, after: JSON.stringify(input) },
      });
      return NextResponse.json({ data: result });
    }
    if (action === "RESCHEDULE") {
      const input = z.object({ matchId: z.string().min(1), scheduledAt: z.string().datetime() }).parse(body);
      await adminRescheduleMatch(admin.id, input.matchId, new Date(input.scheduledAt));
      return NextResponse.json({ data: { rescheduled: true } });
    }
    if (action === "CLEAR_SCHEDULE") {
      const input = z.object({ matchId: z.string().min(1) }).parse(body);
      const result = await adminClearMatchTime(admin.id, input.matchId);
      return NextResponse.json({ data: { cleared: true, ...result } });
    }
    if (action === "PAIRING") {
      const input = z.object({
        matchId: z.string().min(1),
        homeTeamId: z.string().min(1),
        awayTeamId: z.string().min(1),
      }).parse(body);
      await adminConfigureMatchPairing(admin.id, input.matchId, input.homeTeamId, input.awayTeamId);
      return NextResponse.json({ data: { configured: true } });
    }
    if (action === "CONFIGURE") {
      const input = createSchema.extend({ marketId: z.string() }).parse(body);
      const result = await configurePlayoffMatch(admin.id, input.marketId, {
        week: input.week,
        track: input.track,
        homeTeamId: input.homeTeamId,
        awayTeamId: input.awayTeamId,
        scheduledAt: new Date(input.scheduledAt),
      });
      return NextResponse.json({ data: { configured: true, refundedBets: result.refundedBets } });
    }
    return NextResponse.json({ error: "不支持的盘口操作" }, { status: 400 });
  } catch (error) {
    const authError = authErrorResponse(error);
    if (authError) return NextResponse.json({ error: authError.message }, { status: authError.status });
    return NextResponse.json({ error: error instanceof Error ? error.message : "盘口操作失败" }, { status: 400 });
  }
}
