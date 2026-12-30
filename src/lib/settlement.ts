export type SettlementRatios = {
  returnRatioBps: number;
  prizeRatioBps: number;
};

export type SettlementInput = SettlementRatios & {
  totalPool: number;
  winnerPool: number;
  stake: number;
  won?: boolean;
  manualOddsBps?: number | null;
};

export type SettlementResult = {
  returnedStake: number;
  prize: number;
  payout: number;
  recovery: number;
};

const share = (amount: number, bps: number) => Math.floor(amount * bps / 10_000);

export function distributablePrizePool(totalPool: number, prizeRatioBps: number) {
  return share(totalPool, prizeRatioBps);
}

export function optionPoolAmount(option: { injectedAmount: number; bets: { stake: number }[] }) {
  return option.bets.reduce((total, bet) => total + bet.stake, option.injectedAmount);
}

export function calculateSettlement({
  totalPool,
  winnerPool,
  stake,
  returnRatioBps,
  prizeRatioBps,
  won = true,
  manualOddsBps,
}: SettlementInput): SettlementResult {
  if (totalPool < 0 || winnerPool < 0 || (won && winnerPool === 0) || stake < 0) {
    throw new Error("结算参数无效");
  }

  const returnedStake = share(stake, returnRatioBps);
  // Settlement distributes whole coins from an already rounded prize pool.
  const prizePool = distributablePrizePool(totalPool, prizeRatioBps);
  // A locked multiplier is the full payout, not a bonus on top of the stake return.
  const prize = !won ? 0 : manualOddsBps != null
    ? share(stake, manualOddsBps) - returnedStake
    : Math.floor(prizePool * stake / winnerPool);

  return {
    returnedStake,
    prize,
    payout: returnedStake + prize,
    recovery: share(totalPool, 10_000 - returnRatioBps - prizeRatioBps),
  };
}

export function calculatePoolOddsBps(totalPool: number, optionPool: number, returnRatioBps: number, prizeRatioBps: number) {
  return optionPool > 0
    ? returnRatioBps + Math.floor(share(totalPool, prizeRatioBps) * 10_000 / optionPool)
    : 0;
}

export function quoteBet(totalPool: number, optionPool: number, stake: number, ratios: SettlementRatios, manualOddsBps?: number | null) {
  const pool = totalPool + stake;
  const winnerPool = optionPool + stake;
  const { returnRatioBps, prizeRatioBps } = ratios;
  return {
    ...calculateSettlement({ totalPool: pool, winnerPool, stake, returnRatioBps, prizeRatioBps, manualOddsBps }),
    oddsBps: manualOddsBps ?? calculatePoolOddsBps(pool, winnerPool, returnRatioBps, prizeRatioBps),
  };
}

export function estimateWinnings(
  totalPool: number, optionPool: number, stakes: readonly number[], ratios: SettlementRatios, topUp = 0, manualOddsBps?: number | null,
) {
  // Existing orders are already included in both pools. Only the proposed top-up changes them.
  const pool = totalPool + topUp;
  const winnerPool = optionPool + topUp;
  let totalStake = 0;
  let payout = 0;
  for (const stake of topUp > 0 ? [...stakes, topUp] : stakes) {
    totalStake += stake;
    payout += calculateSettlement({ ...ratios, totalPool: pool, winnerPool, stake, manualOddsBps }).payout;
  }
  return { totalStake, payout, net: payout - totalStake };
}

export function validateStake(balance: number, stake: number) {
  const cap = balance;
  if (!Number.isInteger(stake)) return { valid: false, cap, message: "下注额必须为整数" };
  if (stake < 50) {
    return { valid: false, cap, message: "单次下注至少为 50 竞猜币" };
  }
  if (stake > balance) {
    return { valid: false, cap, message: "竞猜币余额不足" };
  }
  return { valid: true, cap, message: "" };
}
