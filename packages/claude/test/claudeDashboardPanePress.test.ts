/** The presses the Now tab draws: a card's title and a row open the task's detail, the buttons run an action, and the detail has its own. */

import { expect, test } from "bun:test"
import type { NowAction } from "@makina/core/nowViewTypes.ts"
import { INTEGRATION_CARD } from "@makina/core/taskStages.ts"
import type { PaneShown } from "../src/dashboardPaneView.tsx"
import { dashboardPaneTree } from "../src/dashboardPaneView.tsx"
import { detailTaskOf } from "../src/paneDetailTask.ts"
import type { PaneDetail } from "../src/paneDetailView.tsx"
import type { NowTaskRef } from "../src/paneNowButtons.tsx"
import { shownOver } from "./claudeDashboardPaneFixtures.ts"
import {
  drawnForm,
  drawnForms,
  drawnText,
  RECORDING_ELEMENTS,
  RECORDING_PRESSABLE_ELEMENTS,
} from "./claudeModUiHarness.ts"
import { paneNowOf } from "./claudePaneNowLayout.ts"
import { failedView, implementingView } from "./claudePaneNowScenes.ts"

/** The pane width these tests lay out for. */
const COLUMNS = 60

/** The plan the scenes' task cards belong to. */
const PLAN = "0001-a"
/** The task of the review card, and the role agent its press opens. */
const REVIEW_TASK = "t2"
const AGENT = "agent-1"

/** The shown pane over the implementing scene, with the role agent of its review card named. */
function implementingShown(): PaneShown {
  return shownOver(
    paneNowOf(implementingView(), undefined, (plan, task) => {
      if (plan === PLAN && task === REVIEW_TASK) {
        return AGENT
      }
    }),
  )
}

/** A detail tab on the review card of {@link implementingShown}, showing two log lines. */
function detailOn(shown: PaneShown, overrides: Partial<PaneDetail> = {}): PaneDetail {
  return {
    tabs: [{ key: "k1", label: "02", closable: true }],
    active: "k1",
    task: detailTaskOf(shown.now, PLAN, "t2"),
    log: {
      lines: [
        { kind: "stage", text: "review · round 2" },
        { kind: "output", text: "lint: 3 errors" },
      ],
    },
    onSelect: () => undefined,
    onClose: () => undefined,
    ...overrides,
  }
}

test("a press on a card's title opens the task's detail, and the buttons run their action", () => {
  const opened: NowTaskRef[] = []
  const acted: NowAction[] = []
  const tree = dashboardPaneTree(RECORDING_PRESSABLE_ELEMENTS, implementingShown(), {
    frame: 0,
    columns: COLUMNS,
    openDetail: (task) => opened.push(task),
    action: (action) => acted.push(action),
  })
  const press = drawnForm(tree, `card-${PLAN}-t2`).onPress as () => void
  press()
  expect(opened).toEqual([{ plan: PLAN, task: "t2" }])
  expect(drawnText(tree).at(-1)).toContain("/makina-stop stops every run")
  const failed = dashboardPaneTree(
    RECORDING_PRESSABLE_ELEMENTS,
    shownOver(paneNowOf(failedView())),
    { frame: 0, columns: COLUMNS, openDetail: () => undefined, action: (a) => acted.push(a) },
  )
  for (const label of ["resume", "retry 03", "open its log"]) {
    const found = drawnForms(failed).find((props) => props.label === label)
    const pressed = found?.onPress as (() => void) | undefined
    pressed?.()
  }
  expect(acted.map((action) => [action.kind, action.plan, action.task])).toEqual([
    ["resume", PLAN, undefined],
    ["retry", PLAN, "t4"],
    ["log", PLAN, "t4"],
  ])
})

test("two plans' tasks of one id draw buttons of different keys", () => {
  const keys = drawnForms(
    dashboardPaneTree(RECORDING_PRESSABLE_ELEMENTS, implementingShown(), {
      frame: 0,
      columns: COLUMNS,
      openDetail: () => undefined,
      action: () => undefined,
    }),
  ).map((props) => String(props.key))
  expect(new Set(keys).size).toBe(keys.length)
  expect(keys).toContain(`card-${PLAN}-t2`)
  expect(keys).toContain(`card-${PLAN}-t3`)
})

test("a surface with no buttons, or a drawing with no handler, draws plain cards and no presses", () => {
  const shown = implementingShown()
  const view = { frame: 0, columns: COLUMNS, openDetail: () => undefined, action: () => undefined }
  const buttonless = dashboardPaneTree(RECORDING_ELEMENTS, shown, view)
  expect(drawnText(buttonless)).toContain("02 Task t2")
  const unhandled = dashboardPaneTree(RECORDING_PRESSABLE_ELEMENTS, shown)
  expect(drawnForms(unhandled)).toEqual([])
})

test("an open detail draws its tabs, its task's header, its agent button and its whole log in place of the view", () => {
  const shown = implementingShown()
  const agents: (string | undefined)[] = []
  const tree = dashboardPaneTree(RECORDING_PRESSABLE_ELEMENTS, shown, {
    frame: 0,
    columns: COLUMNS,
    openAgent: (task) => agents.push(task.agentId),
    detail: detailOn(shown),
  })
  expect(drawnForm(tree, "tab-k1")).toBeDefined()
  expect(drawnForm(tree, "close-k1")).toBeDefined()
  const agent = drawnForm(tree, `agent-${PLAN}-t2`).onPress as () => void
  agent()
  expect(agents).toEqual(["agent-1"])
  const text = drawnText(tree)
  expect(text).toContain("review · round 2")
  expect(text).toContain("lint: 3 errors")
  expect(text.some((line) => line.includes("02 Task t2"))).toBe(true)
})

test("closing a detail and selecting a tab hand the key back to the pane's presses", () => {
  const shown = implementingShown()
  const closed: string[] = []
  const selected: string[] = []
  const tree = dashboardPaneTree(RECORDING_PRESSABLE_ELEMENTS, shown, {
    frame: 0,
    columns: COLUMNS,
    detail: detailOn(shown, {
      onClose: (key) => closed.push(key),
      onSelect: (key) => selected.push(key),
    }),
  })
  const close = drawnForm(tree, "close-k1").onPress as () => void
  close()
  const select = drawnForm(tree, "tab-k1").onPress as () => void
  select()
  expect(closed).toEqual(["k1"])
  expect(selected).toEqual(["k1"])
})

test("a detail whose task left the view says so, and a log that could not be read says why", () => {
  const shown = implementingShown()
  const gone = dashboardPaneTree(RECORDING_PRESSABLE_ELEMENTS, shown, {
    frame: 0,
    columns: COLUMNS,
    detail: detailOn(shown, { task: undefined }),
  })
  expect(drawnText(gone)).toContain("This task is no longer in the view.")
  const unreadable = dashboardPaneTree(RECORDING_PRESSABLE_ELEMENTS, shown, {
    frame: 0,
    columns: COLUMNS,
    detail: detailOn(shown, { log: { error: "the log is missing" } }),
  })
  expect(drawnText(unreadable)).toContain("the log is missing")
})

test("open its log on a failed run resolves the failed task and integration cards in detailTaskOf", () => {
  const failed = paneNowOf(failedView())
  const taskDetail = detailTaskOf(failed, PLAN, "t4")
  expect(taskDetail?.plan).toBe(PLAN)
  expect(taskDetail?.task).toBe("t4")
  const view = failedView()
  const [baseBlock] = view.blocks
  if (baseBlock === undefined) {
    throw new Error("expected failed block")
  }
  const integrationOnly = paneNowOf({
    ...view,
    blocks: [
      {
        ...baseBlock,
        sections: [
          {
            kind: "cards",
            id: "waiting",
            title: "Waiting",
            count: 1,
            more: 0,
            cards: [
              {
                id: `${PLAN}/needs`,
                tone: "failed",
                title: "Failed",
                plan: PLAN,
                stage: "failed",
                agents: [],
                moreAgents: 0,
                log: [],
                actions: [
                  {
                    kind: "log",
                    label: "open its log",
                    primary: false,
                    plan: PLAN,
                    task: INTEGRATION_CARD,
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  })
  const integrationDetail = detailTaskOf(integrationOnly, PLAN, INTEGRATION_CARD)
  expect(integrationDetail?.plan).toBe(PLAN)
  expect(integrationDetail?.task).toBe(INTEGRATION_CARD)
})
