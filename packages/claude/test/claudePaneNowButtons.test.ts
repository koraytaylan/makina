/** What the Now tab draws for its newer states: a block's stop, auto mode, rows waiting for the watch, and the commands behind buttons a surface lacks. */
import { expect, test } from "bun:test"
import { DELIVERY, inputs, inReview, saved } from "@makina/core/test/nowViewFixture.ts"
import { buttonlessLines, paneLines, viewOf } from "./claudePaneNowLayout.ts"
import {
  approvalView,
  blockedItemView,
  failedView,
  implementingView,
  waitingView,
} from "./claudePaneNowScenes.ts"

const WIDE = 60
const NARROW = 33

/** The lines of `lines` that start a block: the subject line of its plan. */
function subjectLines(lines: readonly string[]): string[] {
  return lines.filter((line) => line.startsWith("Plan "))
}

/** The lines of `lines` from the first that starts with `from`, as many as `expected` holds. */
function linesFrom(lines: readonly string[], from: string, expected: readonly string[]): string[] {
  const start = lines.findIndex((line) => line.startsWith(from))
  return lines.slice(start, start + expected.length)
}

test("the stop of running work is a button on the block's subject line, which the title gives way to", () => {
  expect(subjectLines(paneLines(implementingView(), NARROW))).toEqual([
    "Plan 0001-a       0001-a [ stop ]",
  ])
  expect(subjectLines(paneLines(failedView(), WIDE))).toEqual([
    "Plan 0001-a                                           0001-a",
  ])
})

test("auto mode is said above the blocks it starts, once, and an idle view says it in its own lines", () => {
  const autoLine = "Auto mode is on: it starts the next plan by itself."
  const working = paneLines(implementingView({ auto: true }), WIDE)
  const workingHead = [
    "⬢ Makina                                           ⠋ working",
    " Now  Plans 1",
    autoLine,
    "",
  ]
  expect(working.slice(0, workingHead.length)).toEqual(workingHead)
  expect(working.filter((line) => line === autoLine)).toHaveLength(1)
  const idle = paneLines(viewOf(inputs({ auto: true })), WIDE)
  const idleHead = [
    "⬢ Makina                                              ○ auto",
    " Now  Plans 0",
    "",
    "Nothing is running.",
    autoLine,
  ]
  expect(idle.slice(0, idleHead.length)).toEqual(idleHead)
  expect(idle.filter((line) => line === autoLine)).toHaveLength(1)
})

test("items waiting for the watch show their detail and continue button, and a request's row its address", () => {
  expect(paneLines(waitingView(), WIDE)).toEqual([
    "⬢ Makina                                              ○ idle",
    " Now  Plans 1",
    "",
    "Nothing is running.",
    "The watch is off.",
    "",
    "WAITING FOR THE WATCH 2",
    "◎ #5 Issue 5        its reading was interrupted [ continue ]",
    "  nothing takes it while the watch is off",
    "◎ #6 Issue 6   its approval is not recorded yet [ continue ]",
    "  nothing takes it while the watch is off",
    "",
    "WAITING ON OTHERS 1",
    "◎ 0001-a         0001-a · request #41 · 10m [ check it now ]",
    "  once it is merged into main, check it here: nothing looks…",
    "  https://forge.example/41",
    "",
    "Start a plan, or turn on the watch.",
  ])
})

test("a row's address is cut at its end where it does not fit", () => {
  const delivery = { ...DELIVERY, url: "https://forge.example/owner/name/pulls/41" }
  const view = viewOf(
    inputs({
      plans: [inReview("0001-a", { checkpoint: saved("0001-a", { phase: "review", delivery }) })],
    }),
  )
  expect(paneLines(view, WIDE)).toContain(`  ${delivery.url}`)
  expect(paneLines(view, NARROW)).toContain("  https://forge.example/owner/na…")
})

test("a blocked item offers to be read again", () => {
  expect(paneLines(blockedItemView(), WIDE)).toEqual([
    "⬢ Makina                                         ✗ needs you",
    " Now  Plans 0",
    "",
    "#200 Issue 200                                  github issue",
    "━━━━━━━━━━━ ─────────── ─────────── ─────────── ───────────",
    "read        approve     implement   gates       closed",
    "Blocked Read it again as it is, or change it on the tracke…",
    "",
    "NEEDS YOU 1",
    "╭──────────────────────────────────────────────────────────╮",
    "│ ✗ Item blocked #200                                      │",
    "│ read                                                     │",
    "│ no such file                                             │",
    "│ [ read it again ]                                        │",
    "╰──────────────────────────────────────────────────────────╯",
    "",
    "Choose an action to continue.",
  ])
})

test("a surface that draws no buttons names the command behind each action under its card, row and block", () => {
  const failedCard = [
    "╭──────────────────────────────────────────────────────────╮",
    "│ ✗ Run failed 0001-a                                  10m │",
    "│ implement · 03 Task t4                                   │",
    "│ task t4 failed its review                                │",
    "│ $ bun test: 2 failed                                     │",
    "│ resume: /makina-implement 0001-a                         │",
    "│ retry 03: /makina-retry-task 0001-a t4                   │",
    "╰──────────────────────────────────────────────────────────╯",
  ]
  expect(linesFrom(buttonlessLines(failedView(), WIDE), "╭", failedCard)).toEqual(failedCard)
  expect(buttonlessLines(approvalView(), WIDE)).toContain(
    "│ approve: /makina-approve plans/usage                     │",
  )
  expect(buttonlessLines(implementingView(), WIDE)).toContain("stop: /makina-stop-plan 0001-a")
  const waiting = [
    "WAITING FOR THE WATCH 2",
    "◎ #5 Issue 5                     its reading was interrupted",
    "  nothing takes it while the watch is off",
    "  continue: /makina-implement 5",
    "◎ #6 Issue 6                its approval is not recorded yet",
    "  nothing takes it while the watch is off",
    "  continue: /makina-implement 6",
    "",
    "WAITING ON OTHERS 1",
    "◎ 0001-a                          0001-a · request #41 · 10m",
    "  once it is merged into main, check it here: nothing looks…",
    "  https://forge.example/41",
  ]
  expect(linesFrom(buttonlessLines(waitingView(), WIDE), "WAITING FOR", waiting)).toEqual(waiting)
})

test("a surface that draws no buttons shows no line for an action that opens a view, and none where buttons are drawn", () => {
  const lines = buttonlessLines(approvalView(), WIDE).join("\n")
  expect(lines).not.toContain("open the plan")
  expect(paneLines(approvalView(), WIDE).join("\n")).not.toContain("/makina-approve")
})
