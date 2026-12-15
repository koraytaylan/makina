import { describe, expect, test } from "bun:test"
import { chartBarTail } from "../src/dashboardWaveLabels.ts"
import { layoutTaskWaves } from "../src/dashboardWaves.ts"
import { displayWidth, truncateLabel } from "../src/displayWidth.ts"
import { COMPACT_WIDTH, SHORT_LIMIT, task, UNICODE_LIMIT } from "./dashboardWavesFixtures.ts"
import { required } from "./required.ts"

describe("truncateLabel", () => {
  test("keeps labels at the limit and uses the exact ellipsis past it", () => {
    expect(truncateLabel("abcd", SHORT_LIMIT)).toBe("abcd")
    expect(truncateLabel("abcde", SHORT_LIMIT)).toBe("abc…")
    expect(truncateLabel("", SHORT_LIMIT)).toBe("")
    expect(truncateLabel("ab", COMPACT_WIDTH)).toBe("…")
  })

  test("measures terminal display columns and cuts on grapheme boundaries", () => {
    expect(truncateLabel("A😀B", UNICODE_LIMIT + 1)).toBe("A😀B")
    expect(truncateLabel("A😀B", UNICODE_LIMIT)).toBe("A…")
    expect(truncateLabel("漢字漢字", UNICODE_LIMIT + 2)).toBe("漢字…")
    expect(truncateLabel("e\u0301e\u0301e\u0301e\u0301", UNICODE_LIMIT)).toBe("e\u0301e\u0301…")
    expect(truncateLabel("👍🏽👍🏽", UNICODE_LIMIT)).toBe("👍🏽…")
    for (const value of ["漢字漢字", "A😀BC", "😀😀😀😀"]) {
      expect(displayWidth(truncateLabel(value, UNICODE_LIMIT))).toBeLessThanOrEqual(UNICODE_LIMIT)
    }
  })

  test("returns nothing for a nonpositive limit", () => {
    expect(truncateLabel("abc", 0)).toBe("")
    expect(truncateLabel("abc", -1)).toBe("")
  })
})

describe("wide-character chart rows", () => {
  const ChartWidth = 60
  const titles = [
    "plain",
    "漢字 title",
    "漢字".repeat(ChartWidth),
    "😀 emoji",
    "😀".repeat(ChartWidth),
  ]

  test("render every row at exactly the layout width with the full glyph run", () => {
    const inputs = titles.map((title, index) => {
      let choice3: string[]
      if (index) {
        choice3 = ["t0"]
      } else {
        choice3 = []
      }
      return task(`t${index}`, choice3, title)
    })
    const view = layoutTaskWaves(inputs, ChartWidth)
    expect(view.mode).toBe("chart")
    for (const row of view.waves.flat()) {
      const labelWidth = displayWidth(view.header) - displayWidth(view.header.trimStart())
      expect(displayWidth(row.label)).toBe(labelWidth - 1)
      const rendered = row.label + chartBarTail(row)
      expect(displayWidth(rendered)).toBe(row.barOffset + row.glyphs.length)
      expect(rendered.endsWith(row.glyphs)).toBe(true)
    }
    const last = required(view.waves.at(-1), "view waves at 1")
    expect(last.every((row) => displayWidth(row.label + chartBarTail(row)) === ChartWidth)).toBe(
      true,
    )
  })

  test("rows without a bar have no tail", () => {
    const view = layoutTaskWaves([task("x", ["missing"], "漢字")], ChartWidth)
    const row = required(view.unresolved[0], "view unresolved 0")
    expect([row.barOffset, row.glyphs, chartBarTail(row)]).toEqual([0, "", ""])
  })
})
