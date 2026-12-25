import { REGULAR_SEASON_WEEKS } from "./fixed-schedule";

export const REGULAR_BEST_OF = 2;
export const PLAYOFF_BEST_OF = 1;
export const KNOCKOUT_BEST_OF = 3;
export const KNOCKOUT_OPENING_STAKE = 500;
export const BO3_SCORE_HINT = "BO3 三局两胜，比分只能为 2:0、2:1、1:2 或 0:2。";

export function isPlayoffMatch(match: { bestOf?: number | null; isPlayoff?: boolean | null }) {
  return Boolean(match.isPlayoff) || match.bestOf === PLAYOFF_BEST_OF;
}

export function isKnockoutMatch(match: { weekNumber: number; bestOf: number; isPlayoff: boolean }) {
  return match.weekNumber > REGULAR_SEASON_WEEKS && !isPlayoffMatch(match);
}

export function isValidBo3Score(home: number, away: number) {
  return (home === 2 && (away === 0 || away === 1)) || (away === 2 && (home === 0 || home === 1));
}

export function matchFormatLabel(match: { bestOf?: number | null; isPlayoff?: boolean | null; stageLabel?: string | null }) {
  if (isPlayoffMatch(match)) return "加赛 · BO1";
  if (match.stageLabel) return `${match.stageLabel} · BO${KNOCKOUT_BEST_OF}`;
  return match.bestOf === KNOCKOUT_BEST_OF ? "BO3" : "BO2";
}

export function marketTitleForMatch(weekNumber: number, playoff: boolean) {
  if (playoff) return `第 ${weekNumber} 周 · 加赛`;
  return weekNumber > REGULAR_SEASON_WEEKS ? `第 ${weekNumber} 周 · 淘汰赛` : `常规赛第 ${weekNumber} 轮 · 系列赛结果`;
}

export function marketOptionLabels(homeName: string, awayName: string, winnerOnly: boolean) {
  if (winnerOnly) {
    return [
      { label: `${homeName} 胜` },
      { label: `${awayName} 胜` },
    ];
  }
  return [
    { label: `${homeName} 胜（2:0）` },
    { label: "平局（1:1）" },
    { label: `${awayName} 胜（0:2）` },
  ];
}

export function expectedOptionCount(playoff: boolean) {
  return playoff ? 2 : 3;
}
