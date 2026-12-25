export const REGULAR_BEST_OF = 2;
export const PLAYOFF_BEST_OF = 1;

export function isPlayoffMatch(match: { bestOf?: number | null; isPlayoff?: boolean | null }) {
  return Boolean(match.isPlayoff) || match.bestOf === PLAYOFF_BEST_OF;
}

export function matchFormatLabel(match: { bestOf?: number | null; isPlayoff?: boolean | null }) {
  if (isPlayoffMatch(match)) return "加赛 · BO1";
  return match.bestOf === 3 ? "BO3" : "BO2";
}

export function marketTitleForMatch(weekNumber: number, playoff: boolean) {
  return playoff ? `第 ${weekNumber} 周 · 加赛` : `常规赛第 ${weekNumber} 轮 · 系列赛结果`;
}

export function marketOptionLabels(homeName: string, awayName: string, playoff: boolean) {
  if (playoff) {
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
