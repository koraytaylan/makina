/** The Now tab as it is drawn: whole lines at 60 columns for each state of the view, and at 33 columns where it narrows. */
import { expect, test } from "bun:test"
import { paneLines } from "./claudePaneNowLayout.ts"
import {
  approvalView,
  failedView,
  gatesView,
  implementingView,
  readingView,
  watchingView,
} from "./claudePaneNowScenes.ts"

const WIDE = 60
const NARROW = 33

test("a reading with a sub-item left out", () => {
  expect(paneLines(readingView(), WIDE)).toEqual([
    "⬢ Makina                                           ⠋ working",
    " Now  Plans 0",
    "",
    "#128 Usage chart                                github issue",
    "━━━━━━━━━━━ ─────────── ─────────── ─────────── ───────────",
    "read        approve     implement   gates       closed",
    "Reading 0 of 4 sub-items read · 2 reading · 1 left out 10:00",
    "",
    "WORKING 1",
    "╭──────────────────────────────────────────────────────────╮",
    "│ ⠋ Reading #128                                     10:00 │",
    "│ read · 2 of 5 readers running                            │",
    "│ ✓ item                                              0:05 │",
    "│ ↻ #129 Chart   fresh reader                         9:54 │",
    "│ ⠋ #130 Legend  read again                           9:54 │",
    "│ ⧗ #132 Axis    waiting for a free slot                   │",
    "│ › #129: reply refused, reader replaced                   │",
    "│ › #130: waited on a task left out, read again            │",
    "╰──────────────────────────────────────────────────────────╯",
    "",
    "LEFT OUT 1",
    "⊘ #131 Export it",
    "  needs a decision from a person",
    "",
    "Nothing needs you. · /makina-stop stops every run",
  ])
})

test("an approval that waits", () => {
  expect(paneLines(approvalView(), WIDE)).toEqual([
    "⬢ Makina                                         ◎ needs you",
    " Now  Plans 1",
    "",
    "#128 Issue 128                                  github issue",
    "━━━━━━━━━━━ ━━━━━━━━━━━ ─────────── ─────────── ───────────",
    "read        approve     implement   gates       closed",
    "Waiting for you the item is read into 2 tasks            10m",
    "",
    "NEEDS YOU 1",
    "╭──────────────────────────────────────────────────────────╮",
    "│ ◎ Approve the plan 0001-a                            10m │",
    "│ approve · 2 tasks                                        │",
    "│ Nothing is implemented until you approve. The plan waits │",
    "│ on its own branch.                                       │",
    "│ [ approve ] [ open the plan ]                            │",
    "╰──────────────────────────────────────────────────────────╯",
    "",
    "THE PLAN 2",
    "○ 01 Task t1",
    "○ 02 Task t2                                        after 01",
    "",
    "Choose an action to continue.",
  ])
})

test("an implementing run with three task cards", () => {
  expect(paneLines(implementingView(), WIDE)).toEqual([
    "⬢ Makina                                           ⠋ working",
    " Now  Plans 1",
    "",
    "Plan 0001-a                                  0001-a [ stop ]",
    "━━━━━━━━━━━━━━━━━━━ ─────────────────── ───────────────────",
    "implement           gates               landed",
    "Implementing 1 of 5 tasks landed · 3 running",
    "███████████░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░ 1/5",
    "",
    "WORKING 3",
    "╭──────────────────────────────────────────────────────────╮",
    "│ ⠋ 02 Task t2                                        0:30 │",
    "│ review · round 2 · opus                                  │",
    "│ develop ✓  gates ✓  review ●  land ○                     │",
    "│ ⧗ lint      waiting for a free slot                      │",
    "│ ⠋ reviewer  scope 1 of 2                            0:05 │",
    "╰──────────────────────────────────────────────────────────╯",
    "╭──────────────────────────────────────────────────────────╮",
    "│ ⠋ 03 Task t3                                        0:30 │",
    "│ develop                                                  │",
    "│ develop ●  gates ○  review ○  land ○                     │",
    "│ ⠋ developer                                         0:20 │",
    "╰──────────────────────────────────────────────────────────╯",
    "╭──────────────────────────────────────────────────────────╮",
    "│ ⠋ 04 Task t4                                        0:30 │",
    "│ gates                                                    │",
    "│ develop ✓  gates ●  review ○  land ○                     │",
    "│ ⠋ tests                                             0:20 │",
    "╰──────────────────────────────────────────────────────────╯",
    "",
    "UP NEXT 1",
    "○ 05 Task t5                                     waits on 02",
    "",
    "DONE 1",
    "✓ 01 Task t1                                            2:00",
    "",
    "Press a task to open its log. · /makina-stop stops every run",
  ])
})

test("the final gates with a correction", () => {
  expect(paneLines(gatesView(), WIDE)).toEqual([
    "⬢ Makina                                           ⠋ working",
    " Now  Plans 1",
    "",
    "Plan 0001-a                                  0001-a [ stop ]",
    "━━━━━━━━━━━━━━━━━━━ ━━━━━━━━━━━━━━━━━━━ ───────────────────",
    "implement           gates               landed",
    "Final gates 1 of 2 passed · 1 being corrected",
    "████████████████████████████████████████████████████████ 2/2",
    "",
    "WORKING 1",
    "╭──────────────────────────────────────────────────────────╮",
    "│ ⠋ Final gates 0001-a                                0:30 │",
    "│ gates · plan tier                                        │",
    "│ tests ✓  lint ✗                                          │",
    "│ ✓ tests                                             0:50 │",
    "│ ✗ lint                                                   │",
    "│ ⠋ architect  correcting lint                        0:20 │",
    "│ ○ reviewer   reviews the correction next                 │",
    "╰──────────────────────────────────────────────────────────╯",
    "",
    "DONE 1",
    "✓ 2 tasks landed",
    "",
    "Press a task to open its log. · /makina-stop stops every run",
  ])
})

test("a failed run", () => {
  expect(paneLines(failedView(), WIDE)).toEqual([
    "⬢ Makina                                         ✗ needs you",
    " Now  Plans 1",
    "",
    "Plan 0001-a                                           0001-a",
    "━━━━━━━━━━━━━━━━━━━ ─────────────────── ───────────────────",
    "implement           gates               landed",
    "Failed Resume it, or retry the failed task.",
    "████████████████████████████████████████████████████████ 2/3",
    "",
    "NEEDS YOU 1",
    "╭──────────────────────────────────────────────────────────╮",
    "│ ✗ Run failed 0001-a                                  10m │",
    "│ implement · 03 Task t4                                   │",
    "│ task t4 failed its review                                │",
    "│ $ bun test: 2 failed                                     │",
    "│ [ resume ] [ retry 03 ] [ open its log ]                 │",
    "╰──────────────────────────────────────────────────────────╯",
    "",
    "DONE 2",
    "✓ 01 Task t1                                            2:00",
    "✓ 02 Task t2",
    "",
    "Choose an action to continue.",
  ])
})

test("nothing running with a watch on", () => {
  expect(paneLines(watchingView(), WIDE)).toEqual([
    "⬢ Makina                                          ○ watching",
    " Now  Plans 0",
    "",
    "Nothing is running.",
    "Watching GitHub issues of owner/name labeled makina ·",
    "waiting for work · next look in 42s",
    "Last: read #128",
    "[ stop the watch ]",
    "",
    "New work starts by itself. /makina-stop stops it.",
  ])
})

test("a reading at 33 columns", () => {
  expect(paneLines(readingView(), NARROW)).toEqual([
    "⬢ Makina                ⠋ working",
    " Now  Plans 0",
    "",
    "#128 Usage chart     github issue",
    "━━━━━ ───── ───── ───── ─────",
    "read · step 1 of 5",
    "Reading 0 of 4 sub-items r… 10:00",
    "",
    "WORKING 1",
    "╭───────────────────────────────╮",
    "│ ⠋ Reading #128          10:00 │",
    "│ read · 2 of 5 readers runni…  │",
    "│ ✓ item                   0:05 │",
    "│ ↻ #129 Chart   fresh re… 9:54 │",
    "│ ⠋ #130 Legend  read aga… 9:54 │",
    "│ ⧗ #132 Axis    waiting for …  │",
    "│ › #129: reply refused, reade… │",
    "│ › #130: waited on a task lef… │",
    "╰───────────────────────────────╯",
    "",
    "LEFT OUT 1",
    "⊘ #131 Export it",
    "  needs a decision from a person",
    "",
    "Nothing needs you.",
    "/makina-stop stops every run",
  ])
})

test("a failed run at 33 columns", () => {
  expect(paneLines(failedView(), NARROW)).toEqual([
    "⬢ Makina              ✗ needs you",
    " Now  Plans 1",
    "",
    "Plan 0001-a                0001-a",
    "━━━━━━━━━━ ────────── ──────────",
    "implement · step 1 of 3",
    "Failed Resume it, or retry the …",
    "█████████████████████████████ 2/3",
    "",
    "NEEDS YOU 1",
    "╭───────────────────────────────╮",
    "│ ✗ Run failed 0001-a       10m │",
    "│ implement · 03 Task t4        │",
    "│ task t4 failed its review     │",
    "│ $ bun test: 2 failed          │",
    "│ [ resume ] [ retry 03 ]       │",
    "│ [ open its log ]              │",
    "╰───────────────────────────────╯",
    "",
    "DONE 2",
    "✓ 01 Task t1                 2:00",
    "✓ 02 Task t2",
    "",
    "Choose an action to continue.",
  ])
})

test("a narrow row keeps at least twelve cells of its label instead of collapsing it to empty", () => {
  const base = watchingView()
  const narrow = paneLines(
    {
      ...base,
      quiet: [
        {
          kind: "rows",
          id: "waiting",
          title: "Waiting",
          count: 1,
          more: 0,
          rows: [
            {
              id: "row-1",
              mark: "waiting",
              label: "0001-my-important-plan-name",
              note: "written, not reviewed: it cannot be approved yet",
              actions: [{ kind: "repair", label: "review it", primary: false, target: "plans/a" }],
            },
          ],
        },
      ],
    },
    NARROW,
  )
  expect(narrow.some((line) => line.includes("0001-my-imp"))).toBe(true)
})
