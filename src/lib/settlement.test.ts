import { describe, expect, it } from "vitest";
import { assertBetAllowed, assertOwnTeamBetOption, assertSameMarketOption, reconciliation } from "./betting-service";
import { calculatePoolOddsBps, calculateSettlement, estimateWinnings, quoteBet, validateStake } from "./settlement";

describe("dynamic pool settlement", () => {
  it("uses the configured distribution", () => {
    expect(
      calculateSettlement({ totalPool: 10_000, winnerPool: 3_000, stake: 100, returnRatioBps: 2500, prizeRatioBps: 7000 }),
    ).toEqual({
      returnedStake: 25,
      prize: 233,
      payout: 258,
      recovery: 500,
    });
  });

  it("quotes the post-bet pool using the supplied ratios, including a zero return", () => {
    expect(quoteBet(31_193, 14_141, 100, { returnRatioBps: 1000, prizeRatioBps: 9000 }))
      .toMatchObject({ returnedStake: 10, prize: 197, payout: 207 });
    expect(quoteBet(0, 0, 100, { returnRatioBps: 0, prizeRatioBps: 9500 }))
      .toMatchObject({ returnedStake: 0, prize: 95, payout: 95, oddsBps: 9500 });
  });

  it("floors the prize pool before splitting each ticket and pays only the return on a loss", () => {
    const input = { totalPool: 101, winnerPool: 51, stake: 50, returnRatioBps: 2500, prizeRatioBps: 7000 };
    expect(calculateSettlement(input)).toMatchObject({ returnedStake: 12, prize: 68, payout: 80 });
    expect(calculateSettlement({ ...input, won: false, winnerPool: 0 })).toMatchObject({ returnedStake: 12, prize: 0, payout: 12 });
  });

  it("shows existing bets without an input amount and revalues them on a top-up", () => {
    const ratios = { returnRatioBps: 1000, prizeRatioBps: 9000 };
    const current = estimateWinnings(1202, 702, [101, 101], ratios);
    expect(current).toEqual({ totalStake: 202, payout: 330, net: 128 });
    const increased = estimateWinnings(1202, 702, [101, 101], ratios, 100);
    expect(increased).toEqual({ totalStake: 302, payout: 470, net: 168 });
    expect(increased).toEqual(estimateWinnings(1302, 802, [101, 101, 100], ratios));
    expect(estimateWinnings(1000, 1000, [101], { returnRatioBps: 1000, prizeRatioBps: 8000 }))
      .toEqual({ totalStake: 101, payout: 90, net: -11 });
  });

  it("uses the final option pool to calculate a shared settlement odds", () => {
    expect(calculatePoolOddsBps(10_000, 2_500, 2_500, 7_000)).toBe(30_500);
    expect(calculatePoolOddsBps(10_000, 0, 2_500, 7_000)).toBe(0);
  });

  it("blocks stakes outside the balance cap", () => {
    expect(validateStake(1_000, 1_001).valid).toBe(false);
    expect(validateStake(1_000, 1_000).valid).toBe(true);
    expect(validateStake(1_000, 300).valid).toBe(true);
    expect(validateStake(1_000, 49).valid).toBe(false);
    expect(validateStake(1_000, 50).valid).toBe(true);
    expect(validateStake(40, 13).valid).toBe(false);
  });

  it("requires an open market and records no cash exceptions", () => {
    expect(() =>
      assertBetAllowed(
        { marketId: "m1", optionId: "home", stake: 100, idempotencyKey: "7bc1b833-6c7e-47cf-8449-661db52535ce" },
        { userId: "u1", role: "VIEWER", balance: 1000 },
        { id: "m1", status: "OPEN", closesAt: new Date(Date.now() + 60_000) },
      ),
    ).not.toThrow();
    expect(() =>
      assertBetAllowed(
        { marketId: "m1", optionId: "home", stake: 100, idempotencyKey: "8bc1b833-6c7e-47cf-8449-661db52535ce" },
        { userId: "referee", role: "SCOREKEEPER", balance: 1000 },
        { id: "m1", status: "OPEN", closesAt: new Date(Date.now() + 60_000) },
      ),
    ).not.toThrow();
    expect(reconciliation(10_000, 2_500, 7_000, 500)).toEqual({ isBalanced: true, delta: 0 });
  });

  it("rejects expired markets and administrator bets on the server", () => {
    const input = { marketId: "m1", optionId: "home", stake: 100, idempotencyKey: "7bc1b833-6c7e-47cf-8449-661db52535ce" };
    const market = { id: "m1", status: "OPEN" as const, closesAt: new Date(Date.now() - 1) };
    expect(() => assertBetAllowed(input, { userId: "u1", role: "VIEWER", balance: 1000 }, market)).toThrow("该盘口当前不可下注");
    expect(() => assertBetAllowed(input, { userId: "admin", role: "SUPER_ADMIN", balance: 1000 }, { ...market, closesAt: new Date(Date.now() + 60_000) })).toThrow("赛事管理角色不得参与盘口竞猜");
  });

  it("locks a user's first result while allowing top-ups", () => {
    expect(() => assertSameMarketOption([], "home")).not.toThrow();
    expect(() => assertSameMarketOption(["home", "home"], "home")).not.toThrow();
    expect(() => assertSameMarketOption(["home"], "away")).toThrow("同一场比赛只能选择一种结果");
  });

  it("only allows players in the match to bet on their own team winning 2:0", () => {
    const match = { homeTeamId: "home-team", awayTeamId: "away-team" };
    expect(() => assertOwnTeamBetOption("home-team", match, "home")).not.toThrow();
    expect(() => assertOwnTeamBetOption("home-team", match, "draw")).toThrow("只能竞猜本队 2:0");
    expect(() => assertOwnTeamBetOption("home-team", match, "away")).toThrow("只能竞猜本队 2:0");
    expect(() => assertOwnTeamBetOption("away-team", match, "away")).not.toThrow();
    expect(() => assertOwnTeamBetOption("away-team", match, "home")).toThrow("只能竞猜本队 2:0");
    expect(() => assertOwnTeamBetOption("away-team", match, "draw")).toThrow("只能竞猜本队 2:0");
    expect(() => assertOwnTeamBetOption("allied-team", match, "home")).not.toThrow();
    expect(() => assertOwnTeamBetOption("allied-team", match, "draw")).not.toThrow();
    expect(() => assertOwnTeamBetOption(null, match, "away")).not.toThrow();
  });

  it("only allows players in a playoff to bet on their own team winning", () => {
    const match = { homeTeamId: "home-team", awayTeamId: "away-team", bestOf: 1, isPlayoff: true };
    expect(() => assertOwnTeamBetOption("home-team", match, "home")).not.toThrow();
    expect(() => assertOwnTeamBetOption("home-team", match, "away")).toThrow("只能竞猜本队获胜");
    expect(() => assertOwnTeamBetOption("away-team", match, "away")).not.toThrow();
  });
});
