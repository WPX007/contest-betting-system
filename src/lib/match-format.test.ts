import { describe, expect, it } from "vitest";
import { expectedOptionCount, isKnockoutMatch, isPlayoffMatch, isValidBo3Score, marketOptionLabels, marketTitleForMatch, matchFormatLabel } from "./match-format";

describe("knockout format", () => {
  it("distinguishes BO3 bracket matches from BO1 tiebreakers in the same week", () => {
    expect(isKnockoutMatch({ weekNumber: 12, bestOf: 3, isPlayoff: false })).toBe(true);
    expect(isKnockoutMatch({ weekNumber: 12, bestOf: 1, isPlayoff: true })).toBe(false);
    expect(isKnockoutMatch({ weekNumber: 11, bestOf: 2, isPlayoff: false })).toBe(false);
    expect(matchFormatLabel({ stageLabel: "胜者组 W1", bestOf: 3 })).toBe("胜者组 W1 · BO3");
  });

  it("requires exactly two wins for the winner and zero or one for the loser", () => {
    for (const [home, away] of [[2, 0], [2, 1], [1, 2], [0, 2]]) expect(isValidBo3Score(home, away)).toBe(true);
    for (const [home, away] of [[1, 0], [1, 1], [2, 2], [3, 0], [1, 3], [2, -1]]) expect(isValidBo3Score(home, away)).toBe(false);
  });
});

describe("playoff match format", () => {
  it("treats BO1 and isPlayoff as 加赛", () => {
    expect(isPlayoffMatch({ bestOf: 1 })).toBe(true);
    expect(isPlayoffMatch({ bestOf: 2, isPlayoff: true })).toBe(true);
    expect(isPlayoffMatch({ bestOf: 2, isPlayoff: false })).toBe(false);
    expect(matchFormatLabel({ bestOf: 1, isPlayoff: true })).toBe("加赛 · BO1");
    expect(matchFormatLabel({ bestOf: 2 })).toBe("BO2");
  });

  it("only offers win or lose for playoff markets", () => {
    expect(marketOptionLabels("战队01-A", "战队02-A", true)).toEqual([
      { label: "战队01-A 胜" },
      { label: "战队02-A 胜" },
    ]);
    expect(marketOptionLabels("战队01-A", "战队02-A", false)).toHaveLength(3);
    expect(expectedOptionCount(true)).toBe(2);
    expect(marketTitleForMatch(5, true)).toBe("第 5 周 · 加赛");
  });
});
