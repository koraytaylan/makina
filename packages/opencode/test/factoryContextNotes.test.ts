import { expect, test } from "bun:test"
import { compactFindings, PRIOR_FINDING_NOTE_LIMIT } from "@makina/core/factoryFindings.ts"
import { LONE_SURROGATE } from "./factoryContextSupport.ts"

test("a compacted astral note keeps whole code points and fits its limit with the marker", () => {
  // Every astral character is two code units, so an even cut point would split one without care.
  const note = "😀".repeat(PRIOR_FINDING_NOTE_LIMIT)
  const [compacted] = compactFindings([{ title: "t", severity: "major", note }])
  const kept = compacted?.note ?? ""
  expect(kept.length).toBeLessThanOrEqual(PRIOR_FINDING_NOTE_LIMIT)
  expect(LONE_SURROGATE.test(kept)).toBe(false)
  expect(kept).toEndWith("…")
  expect(kept.slice(0, -1)).toBe("😀".repeat((PRIOR_FINDING_NOTE_LIMIT - 2) / 2))
})

test("a compacted note drops an astral character straddling the cut and keeps one ending on it", () => {
  const cut = PRIOR_FINDING_NOTE_LIMIT - 1
  // The pair occupies code units cut - 1 and cut, so the cut would leave its high half alone.
  const straddling = `${"x".repeat(cut - 1)}😀tail`
  // Shifted one unit left, the same pair ends exactly at the cut and is kept whole.
  const ending = `${"x".repeat(cut - 2)}😀tail`
  const [dropped, kept] = compactFindings([
    { title: "a", severity: "major", note: straddling },
    { title: "b", severity: "major", note: ending },
  ])
  expect(dropped?.note).toBe(`${"x".repeat(cut - 1)}…`)
  expect(kept?.note).toBe(`${"x".repeat(cut - 2)}😀…`)
  expect(kept?.note?.length).toBe(PRIOR_FINDING_NOTE_LIMIT)
})

test("a compacted ASCII note uses the whole limit and a note within it is kept unchanged", () => {
  const long = "x".repeat(PRIOR_FINDING_NOTE_LIMIT + 1)
  const exact = "y".repeat(PRIOR_FINDING_NOTE_LIMIT)
  const [cut, kept] = compactFindings([
    { title: "a", severity: "major", note: long },
    { title: "b", severity: "minor", note: exact },
  ])
  expect(cut?.note).toBe(`${"x".repeat(PRIOR_FINDING_NOTE_LIMIT - 1)}…`)
  expect(kept?.note).toBe(exact)
})
