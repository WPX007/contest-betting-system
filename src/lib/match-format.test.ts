import { describe, expect, it } from "vitest";
import { expectedOptionCount, isPlayoffMatch, marketOptionLabels, marketTitleForMatch, matchFormatLabel } from "./match-format";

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
