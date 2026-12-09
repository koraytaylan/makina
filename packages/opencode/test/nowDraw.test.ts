/** The run panel's drawing of the Now view as lines: the rail, the narrow rules, cards, rows and commands. */
import { expect, test } from "bun:test"
import { displayWidth } from "@makina/core/dashboardWaveLabels.ts"
import { nowView } from "@makina/core/nowView.ts"
import type { NowAction, NowBlock, NowCard, NowRow, NowView } from "@makina/core/nowViewTypes.ts"
import { NOW, only } from "@makina/core/test/nowViewFixture.ts"
import { headerLine, railLines, sentenceLine, subjectLine } from "../src/nowDrawBlock.ts"
import { cardDraw } from "../src/nowDrawCard.ts"
import { commandLines, commandText } from "../src/nowDrawCommand.ts"
import { rowLines } from "../src/nowDrawRow.ts"
import { type Drawing, type DrawLine, piecesWidth } from "../src/nowDrawText.ts"
import { failureLines, hintLines, idleLines } from "../src/nowDrawView.ts"
import { SCENARIOS } from "./nowPanelScenarios.ts"

/** The widths the drawings are made at: a wide panel's content and the narrow reference's. */
const WIDE_COLUMNS = 58
const NARROW_COLUMNS = 31
/** A title of wide glyphs, longer than the narrow reference holds. */
const WIDE_TITLE = "日本語".repeat(NARROW_COLUMNS)

/** The names of the rail of a reading, in order, however they are spaced. */
const RAIL_NAMES = /read\s+approve\s+implement\s+gates\s+closed/u

/** The columns the commands are drawn in. */
const COMMAND_WIDTH = 40
const WIDE: Drawing = { width: WIDE_COLUMNS, narrow: false, spinner: "⠋" }
const NARROW: Drawing = { width: NARROW_COLUMNS, narrow: true, spinner: "⠋" }

/** The plain text of a drawn line, its value at the right after a gap. */
function plain(line: DrawLine): string {
  const left = line.left.map((entry) => entry.text).join("")
  const right = (line.right ?? []).map((entry) => entry.text).join("")
  return `${left}|${right}`
}

/** The block of the scenario `name`, built through the real view. */
function blockOf(name: string): NowBlock {
  const found = SCENARIOS.find((candidate) => candidate.name === name)
  if (found === undefined) {
    throw new Error(`No scenario is called ${name}`)
  }
  return only(nowView(found.make(), NOW))
}

/** The first card of the first section of `block`. */
function firstCard(block: NowBlock): NowCard {
  for (const section of block.sections) {
    if (section.kind === "cards" && section.cards[0] !== undefined) {
      return section.cards[0]
    }
  }
  throw new Error("The block has no card")
}

test("a wide rail names every step under its segment and a narrow one names the current step and its place", () => {
  const { rail } = blockOf("a reading")
  const wide = railLines(rail, WIDE)
  expect(wide).toHaveLength(2)
  expect(plain(wide[1] as DrawLine)).toMatch(RAIL_NAMES)
  const narrow = railLines(rail, NARROW)
  expect(narrow).toHaveLength(2)
  expect(plain(narrow[1] as DrawLine)).toBe("read · step 1 of 5|")
  for (const line of [...wide, ...narrow]) {
    expect(piecesWidth(line.left)).toBeLessThanOrEqual(WIDE_COLUMNS)
  }
})

test("the narrow sentence drops a headline that only repeats the rail's step, the wide one keeps it", () => {
  const block = blockOf("an implementing run")
  expect(plain(sentenceLine(block, WIDE))).toContain("Implementing")
  expect(plain(sentenceLine(block, NARROW))).not.toContain("Implementing")
  expect(plain(sentenceLine(block, NARROW))).toContain("tasks landed")
})

/** The lines of every card and row of `block` at `drawing`. */
function sectionLines(block: NowBlock, drawing: Drawing): DrawLine[] {
  return block.sections.flatMap((section) => {
    if (section.kind === "cards") {
      return section.cards.flatMap((card) => cardDraw(card, drawing).lines)
    }
    return section.rows.flatMap((row) => rowLines(row, drawing))
  })
}

/** Every line the panel draws of `view` at `drawing`. */
function linesOf(view: NowView, drawing: Drawing): DrawLine[] {
  const head = [headerLine(view, drawing), ...idleLines(view, drawing)]
  const blocks = view.blocks.flatMap((block) => [
    subjectLine(block, drawing),
    ...railLines(block.rail, drawing),
    sentenceLine(block, drawing),
    ...sectionLines(block, drawing),
  ])
  return [...head, ...blocks]
}

test("no drawn line is wider than its drawing, at either width, in any state", () => {
  for (const scenario of SCENARIOS) {
    const view = nowView(scenario.make(), NOW)
    for (const drawing of [WIDE, NARROW]) {
      for (const line of linesOf(view, drawing)) {
        expect(piecesWidth(line.left) + piecesWidth(line.right)).toBeLessThanOrEqual(drawing.width)
      }
    }
  }
})

test("a card keeps its agent rows at the narrow width and drops its track and totals", () => {
  const card = firstCard(blockOf("an implementing run"))
  const wide = cardDraw(card, WIDE).lines.map(plain)
  const narrow = cardDraw(card, NARROW).lines.map(plain)
  expect(wide.some((line) => line.includes("develop ✓"))).toBe(true)
  expect(narrow.some((line) => line.includes("develop ✓"))).toBe(false)
  expect(narrow.some((line) => line.includes("reviewer"))).toBe(true)
  expect(narrow.some((line) => line.includes("lint"))).toBe(true)
})

test("a card of a wide-glyph title keeps every line inside the width", () => {
  const card: NowCard = {
    ...firstCard(blockOf("an implementing run")),
    title: WIDE_TITLE,
  }
  for (const line of cardDraw(card, NARROW).lines) {
    expect(piecesWidth(line.left) + piecesWidth(line.right)).toBeLessThanOrEqual(NARROW.width)
  }
})

test("an action is the command a person types, and a log or a stop is not drawn", () => {
  const approve: NowAction = {
    kind: "approve",
    label: "approve",
    primary: true,
    target: "plans/x",
    plan: "0001-a",
  }
  const start: NowAction = { kind: "start", label: "start", primary: true, plan: "0002-b" }
  const resume: NowAction = { kind: "resume", label: "resume", primary: true, plan: "0003-c" }
  const retry: NowAction = {
    kind: "retry",
    label: "retry 04",
    primary: false,
    plan: "0001-a",
    task: "t4",
  }
  const plans: NowAction = { kind: "plans", label: "open the plan", primary: false }
  const log: NowAction = { kind: "log", label: "log", primary: false, plan: "0001-a", task: "t4" }
  const stop: NowAction = { kind: "stop", label: "stop", primary: false, plan: "0001-a" }
  expect(commandText(approve)).toBe("/makina-approve plans/x")
  expect(commandText(start)).toBe("/makina-implement 0002-b")
  expect(commandText(resume)).toBe("/makina-implement 0003-c")
  expect(commandText(retry)).toBe("retry 04: /makina, select it, press t")
  expect(commandText(plans)).toBe("open the plan: /makina")
  expect(commandText(log)).toBeUndefined()
  expect(commandText(stop)).toBeUndefined()
  expect(commandLines([log, stop, approve], COMMAND_WIDTH, "  ").map(plain)).toEqual([
    "  /makina-approve plans/x|",
  ])
})

test("a row keeps its label and gives up its right-hand parts before its label is squeezed", () => {
  const row: NowRow = {
    label: "Task with a rather long label",
    mark: "waiting",
    ref: "after 01",
    note: "waits for review",
    clock: "2:00",
    tokens: "1.5k",
    actions: [],
  } as unknown as NowRow
  const wide = plain(rowLines(row, WIDE)[0] as DrawLine)
  expect(wide).toContain("after 01")
  const narrow = rowLines(row, NARROW)[0] as DrawLine
  expect(plain(narrow)).toContain("waits for review")
  expect(plain(narrow)).not.toContain("after 01")
  expect(plain(narrow)).not.toContain("2:00")
  expect(displayWidth(plain(narrow).replace("|", ""))).toBeLessThanOrEqual(NARROW.width)
})

test("the failure lines carry a failed poll first, then each part of the view that could not be read", () => {
  const view = nowView(
    { ...SCENARIOS[8]?.make(), failures: ["the plans cannot be read: bad"] } as never,
    NOW,
  )
  expect(failureLines(view, "disk", 60)).toEqual([
    "makina: refresh failed: disk",
    "makina: the plans cannot be read: bad",
  ])
  expect(failureLines(undefined, "disk", 60)).toEqual(["makina: disk"])
  expect(failureLines(view, "", 60)).toEqual(["makina: the plans cannot be read: bad"])
  expect(hintLines(view, NARROW).length).toBeGreaterThan(0)
})
