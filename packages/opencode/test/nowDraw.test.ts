/** The run panel's drawing of the Now view as lines: the rail, the narrow rules, cards, rows and commands. */
import { expect, test } from "bun:test"
import { displayWidth } from "@makina/core/dashboardWaveLabels.ts"
import { nowView } from "@makina/core/nowView.ts"
import type { NowAction, NowBlock, NowCard, NowRow, NowView } from "@makina/core/nowViewTypes.ts"
import { NOW, only } from "@makina/core/test/nowViewFixture.ts"
import { headerLine, railLines, sentenceLine, subjectLine } from "../src/nowDrawBlock.ts"
import { cardDraw } from "../src/nowDrawCard.ts"
import { actionLine, actionLines } from "../src/nowDrawCommand.ts"
import { rowLines } from "../src/nowDrawRow.ts"
import { type Drawing, type DrawLine, piecesWidth } from "../src/nowDrawText.ts"
import { autoLines, failureLines, hintLines, idleLines } from "../src/nowDrawView.ts"
import { autoRestInputs, autoRunInputs, SCENARIOS } from "./nowPanelScenarios.ts"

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

/** The lines of every card and row of `block`, and of the actions of all three, at `drawing`. */
function sectionLines(block: NowBlock, drawing: Drawing): DrawLine[] {
  const actions = block.sections.flatMap((section) => {
    if (section.kind === "cards") {
      return section.cards.flatMap((card) => card.actions)
    }
    return section.rows.flatMap((row) => row.actions)
  })
  const drawn = [...block.actions, ...actions].flatMap((action) => {
    const line = actionLine(action, drawing.width, " ")
    return [line].filter((drawnLine) => drawnLine !== undefined)
  })
  const lines = block.sections.flatMap((section) => {
    if (section.kind === "cards") {
      return section.cards.flatMap((card) => cardDraw(card, drawing).lines)
    }
    return section.rows.flatMap((row) => rowLines(row, drawing))
  })
  return [...lines, ...drawn]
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

/** One action of each kind the panel draws, and the two it does not. */
const APPROVE: NowAction = {
  kind: "approve",
  label: "approve",
  primary: true,
  target: "plans/x",
  plan: "0001-a",
}
const START: NowAction = { kind: "start", label: "start", primary: false, plan: "0002-b" }
const RESUME: NowAction = { kind: "resume", label: "resume", primary: true, plan: "0003-c" }
const RETRY: NowAction = {
  kind: "retry",
  label: "retry 04",
  primary: false,
  plan: "0001-a",
  task: "t4",
}
const STOP: NowAction = { kind: "stop", label: "stop", primary: false, plan: "0001-a" }
const ITEM: NowAction = { kind: "item", label: "read it again", primary: true, item: "200" }
const CHECK: NowAction = { kind: "check", label: "check it now", primary: false, plan: "0001-a" }
const REPAIR: NowAction = { kind: "repair", label: "review it", primary: false, target: "plans/y" }
const PLANS: NowAction = { kind: "plans", label: "open the plan", primary: false, plan: "0001-a" }
const LOG: NowAction = { kind: "log", label: "log", primary: false, plan: "0001-a", task: "t4" }

test("an action is a line of its label and the command a press runs, for every kind that runs one or opens the dashboard", () => {
  const drawn = (action: NowAction) => {
    const line = actionLine(action, COMMAND_WIDTH, "")
    return line && plain(line)
  }
  expect(drawn(APPROVE)).toBe("▸ approve  /makina-approve plans/x|")
  expect(drawn(START)).toBe("▸ start  /makina-implement 0002-b|")
  expect(drawn(RESUME)).toBe("▸ resume  /makina-implement 0003-c|")
  expect(drawn(RETRY)).toBe("▸ retry 04  /makina-retry-task 0001-a t4|")
  expect(drawn(STOP)).toBe("▸ stop  /makina-stop-plan 0001-a|")
  expect(drawn(ITEM)).toBe("▸ read it again  /makina-implement 200|")
  expect(drawn(CHECK)).toBe("▸ check it now  /makina-implement 0001-a|")
  expect(drawn(REPAIR)).toBe("▸ review it  /makina-repair plans/y|")
  expect(drawn(PLANS)).toBe("▸ open the plan  /makina|")
})

test("a log draws its label without a command, and an action that lacks what it needs draws nothing", () => {
  const logLine = actionLine(LOG, COMMAND_WIDTH, "")
  expect(logLine && plain(logLine)).toBe("▸ log|")
  expect(actionLine({ ...LOG, task: undefined } as NowAction, COMMAND_WIDTH, "")).toBeUndefined()
  expect(
    actionLine({ ...APPROVE, target: undefined } as NowAction, COMMAND_WIDTH, ""),
  ).toBeUndefined()
  expect(actionLine({ ...RETRY, task: undefined } as NowAction, COMMAND_WIDTH, "")).toBeUndefined()
  const lines = actionLines([LOG, STOP, APPROVE], COMMAND_WIDTH, "  ")
  expect(lines.map((entry) => entry.action.kind)).toEqual(["log", "stop", "approve"])
  expect(lines.map((entry) => plain(entry.line))).toEqual([
    "  ▸ log|",
    "  ▸ stop  /makina-stop-plan 0001-a|",
    "  ▸ approve  /makina-approve plans/x|",
  ])
})

test("the label is in the accent color, bold when primary, and the command is dim", () => {
  const primary = actionLine(APPROVE, COMMAND_WIDTH, "")?.left ?? []
  const plainOne = actionLine(RETRY, COMMAND_WIDTH, "")?.left ?? []
  const labelOf = (pieces: typeof primary, text: string) =>
    pieces.find((entry) => entry.text === text)
  expect(labelOf(primary, "approve")).toMatchObject({ hue: "accent", bold: true })
  expect(labelOf(plainOne, "retry 04")).toMatchObject({ hue: "accent" })
  expect(labelOf(plainOne, "retry 04")?.bold).toBe(false)
  const command = primary.at(-1)
  expect(command).toMatchObject({ text: "/makina-approve plans/x", hue: "muted", dim: true })
})

test("a narrow line keeps the label and cuts the command, and a label wider than the line is cut too", () => {
  const narrow = actionLine(RETRY, NARROW_COLUMNS, "")
  const text = plain(narrow as DrawLine)
  expect(text.startsWith("▸ retry 04  /makina-retry-task")).toBe(true)
  expect(text.endsWith("…|")).toBe(true)
  expect(piecesWidth(narrow?.left)).toBeLessThanOrEqual(NARROW_COLUMNS)
  const wide: NowAction = { ...APPROVE, label: WIDE_TITLE }
  const cut = actionLine(wide, NARROW_COLUMNS, " ")
  expect(piecesWidth(cut?.left)).toBeLessThanOrEqual(NARROW_COLUMNS)
  expect(plain(cut as DrawLine).startsWith(" ▸ 日本語")).toBe(true)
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

/** A row of a list as a view builds it, with only what a test sets. */
function rowOf(changes: Partial<NowRow>): NowRow {
  return { id: "row", mark: "waiting", label: "Request #41", actions: [], ...changes }
}

test("a row's url is its own dim line under it, whole when it fits and cut at its end when it does not", () => {
  const short = rowLines(rowOf({ url: "https://forge.example/41" }), WIDE)
  expect(short.map(plain)).toEqual(["◎ Request #41|", "  https://forge.example/41|"])
  expect(short[1]?.left[0]).toMatchObject({ hue: "muted" })
  const url = "https://forge.example/owner/name/pull/4121/files"
  const [, cut] = rowLines(rowOf({ url }), NARROW)
  const text = plain(cut as DrawLine).replace("|", "")
  expect(text.startsWith("  https://forge.example/owner")).toBe(true)
  expect(text.endsWith("…")).toBe(true)
  expect(displayWidth(text)).toBeLessThanOrEqual(NARROW_COLUMNS)
})

test("a row draws its detail before its url and no line for an action, which its component draws", () => {
  const lines = rowLines(
    rowOf({
      detail: "waiting for review",
      url: "https://forge.example/41",
      actions: [CHECK],
    }),
    WIDE,
  )
  expect(lines.map(plain)).toEqual([
    "◎ Request #41|",
    "  waiting for review|",
    "  https://forge.example/41|",
  ])
})

test("auto mode's state word is drawn as the watch's is, and its line sits under the header while blocks hold the view", () => {
  const rest = nowView(autoRestInputs(), NOW)
  expect(rest.state).toBe("auto")
  const header = headerLine(rest, WIDE)
  expect(plain(header)).toContain("○ auto")
  expect(header.right?.[0]).toMatchObject({ hue: "muted" })
  const watching = nowView(SCENARIOS[7]?.make() as never, NOW)
  expect(headerLine(watching, WIDE).right?.[0]).toMatchObject({ hue: "muted" })
  // With nothing else under way the idle text already says it, so the line is not drawn twice.
  expect(autoLines(rest, WIDE)).toEqual([])
  const working = nowView(autoRunInputs(), NOW)
  expect(working.auto).toBeDefined()
  expect(autoLines(working, WIDE).map(plain)).toEqual([`${working.auto}|`])
  expect(autoLines(nowView(SCENARIOS[2]?.make() as never, NOW), WIDE)).toEqual([])
})
