/** A failed task's retry button on the dashboard pane: which rows carry it, its wire, drawing and press. */
import { beforeEach, expect, test } from "bun:test"
import { BRIDGE_COMMAND_TOOL } from "../src/claude/bridgeProtocol.ts"
import {
  commandLabel,
  MOD_REQUEST_COMMAND_NAME,
  RETRY_TASK_COMMAND_NAME,
} from "../src/claude/commandCatalog.ts"
import { CANCEL_LABEL, RETRY_CONFIRM_LABEL } from "../src/claude/commandConfirm.ts"
import { dashboardPaneModel } from "../src/claude/dashboardPane.ts"
import { dashboardPaneTree, FOOTER_TEXT } from "../src/claude/dashboardPaneView.tsx"
import { refreshOpenPane } from "../src/claude/modPane.ts"
import { PANE_FIELD_CHARACTERS, PANE_TEXT_CHARACTERS } from "../src/claude/paneFields.ts"
import {
  encodePaneModel,
  PANE_TITLE,
  type PaneModel,
  type PaneTask,
  parsePaneModel,
} from "../src/claude/paneModel.ts"
import { RETRY_BUTTON_LABEL, RETRY_PRESS_HINT_TEXT } from "../src/claude/paneRetryView.tsx"
import { rankedRows } from "../src/claude/paneTasks.ts"
import type { DashboardTask } from "../src/dashboardTypes.ts"
import { forEachSequentially } from "../src/sequential.ts"
import type { TaskStatus } from "../src/types.ts"
import { captureMod } from "./claudeBridgeHarness.ts"
import {
  descendingPlans,
  drawPane,
  forgetPaneHolder,
  mcpText,
  paneContext,
  paneReplies,
} from "./claudeDashboardPaneFixtures.ts"
import { answeringHello, POLL_ATTEMPTS, POLL_INTERVAL_MS, toolResult } from "./claudeMcpHarness.ts"
import {
  answerDialog,
  DISMISSED,
  drawnForm,
  drawnForms,
  drawnText,
  RECORDING_ELEMENTS,
  RECORDING_PRESSABLE_ELEMENTS,
} from "./claudeModUiHarness.ts"
import { pollUntil } from "./timing.ts"

const SLUG = "0007-retry-widget"
const WIDE = 100
const POLL = { attempts: POLL_ATTEMPTS, intervalMs: POLL_INTERVAL_MS }
const REFRESH = new AbortController().signal
/** What the stubbed engine answers a retry with. */
const RETRIED = `Retrying T1 of ${SLUG} in its live run with a fresh budget.`

beforeEach(forgetPaneHolder)

function task(id: string, status: TaskStatus): DashboardTask {
  return { id, title: `Task ${id}`, status, dependsOn: [], filePath: `tasks/${id}.md` }
}

/** The pane rows of `tasks`, all of the plan `plan`. */
function rowsOf(tasks: readonly DashboardTask[], plan = SLUG): PaneTask[] {
  return rankedRows(tasks.map((entry) => ({ task: entry, plan })))
}

test("only a failed task whose id and plan slug are whole names its plan for a retry", () => {
  const [failed, done] = rowsOf([task("T1", "failed"), task("T2", "done")])
  expect(failed).toMatchObject({ status: "failed", id: "T1", retryPlan: SLUG })
  expect(done?.retryPlan).toBeUndefined()
  const longId = "T".repeat(PANE_FIELD_CHARACTERS + 1)
  expect(rowsOf([task(longId, "failed")])[0]?.retryPlan).toBeUndefined()
  const longSlug = "9".repeat(PANE_TEXT_CHARACTERS + 1)
  expect(rowsOf([task("T1", "failed")], longSlug)[0]?.retryPlan).toBeUndefined()
})

/** A pane at rest whose task rows are `rows`. */
function paneWith(rows: readonly PaneTask[]): PaneModel {
  return { ...dashboardPaneModel(descendingPlans(1)), tasks: { rows } }
}

const FAILED: PaneTask = { status: "failed", id: "T1", title: "Task T1", retryPlan: SLUG }

test("a failed task's retry plan survives the wire, and on any other status the model is refused", () => {
  const model = paneWith([FAILED])
  expect(parsePaneModel(encodePaneModel(model))?.tasks.rows).toEqual([FAILED])
  for (const status of ["done", "stopped", "in_progress"] as const) {
    expect(parsePaneModel(encodePaneModel(paneWith([{ ...FAILED, status }])))).toBeUndefined()
  }
  const unbounded = { ...FAILED, retryPlan: "9".repeat(PANE_TEXT_CHARACTERS + 1) }
  expect(parsePaneModel(encodePaneModel(paneWith([unbounded])))).toBeUndefined()
})

test("a failed task naming its plan draws a keyed retry button whose press runs the view's handler", () => {
  const pressed: PaneTask[] = []
  const unnamed: PaneTask = { status: "failed", id: "T2", title: "Task T2" }
  const tree = dashboardPaneTree(RECORDING_PRESSABLE_ELEMENTS, paneWith([FAILED, unnamed]), {
    frame: 0,
    columns: WIDE,
    retryTask: (row) => pressed.push(row),
  })
  expect(drawnForms(tree).map((props) => [props.key, props.label, props.variant])).toEqual([
    [`retry-${SLUG}-T1`, RETRY_BUTTON_LABEL, "primary"],
  ])
  const press = drawnForm(tree, `retry-${SLUG}-T1`).onPress as () => void
  press()
  expect(pressed).toEqual([FAILED])
  expect(drawnText(tree).at(-1)).toBe(`${RETRY_PRESS_HINT_TEXT} · ${FOOTER_TEXT}`)
})

test("without a Button or a handler no retry button is drawn and the footer names no retry", () => {
  const model = paneWith([FAILED])
  const view = { frame: 0, columns: WIDE }
  const unhandled = dashboardPaneTree(RECORDING_PRESSABLE_ELEMENTS, model, view)
  const buttonless = dashboardPaneTree(RECORDING_ELEMENTS, model, { ...view, retryTask: () => 0 })
  for (const tree of [unhandled, buttonless]) {
    expect(drawnForms(tree)).toEqual([])
    expect(drawnText(tree).at(-1)).toBe(FOOTER_TEXT)
  }
})

/** A main-chat pane drawn with buttons over a failed task, whose engine answers a retry with `RETRIED`. */
async function pressHarness(answers: readonly (string | null)[]) {
  const hooks = captureMod()
  const { ctx, transcript } = paneContext()
  const toasts: string[] = []
  const runs: unknown[] = []
  let invalidations = 0
  const replies = paneReplies(paneWith([FAILED]))
  ctx.mcp.call = answeringHello((_server, tool, args) => {
    if (tool === BRIDGE_COMMAND_TOOL && args.name === MOD_REQUEST_COMMAND_NAME) {
      return Promise.resolve(mcpText(replies[String(args.args)]))
    }
    if (tool === BRIDGE_COMMAND_TOOL) {
      runs.push({ name: args.name, args: args.args })
    }
    return Promise.resolve(toolResult({ ok: true, text: RETRIED, changed: true }))
  })
  ctx.ui.resolve = () => RECORDING_PRESSABLE_ELEMENTS
  ctx.ui.toast = (text) => {
    toasts.push(text)
  }
  ctx.ui.invalidate = () => {
    invalidations += 1
  }
  const asked = answerDialog(ctx, answers)
  await refreshOpenPane(ctx, REFRESH)
  const press = async () => {
    const onPress = drawnForm(await drawPane(hooks, ctx), `retry-${SLUG}-T1`).onPress as () => void
    onPress()
  }
  return { asked, runs, toasts, transcript, press, invalidations: () => invalidations }
}

test("a confirmed retry runs the typed retry command for the plan and task, shows its line and redraws", async () => {
  const h = await pressHarness([RETRY_CONFIRM_LABEL])
  await h.press()
  expect(await pollUntil(() => h.invalidations() > 0, POLL)).toBe(true)
  expect(h.asked).toEqual([
    {
      question: `Retry task T1 of ${SLUG} with a fresh budget?`,
      options: [RETRY_CONFIRM_LABEL, CANCEL_LABEL],
      header: PANE_TITLE,
    },
  ])
  expect(h.runs).toEqual([{ name: RETRY_TASK_COMMAND_NAME, args: `${SLUG} T1` }])
  expect(h.toasts).toEqual([RETRIED])
  expect(h.transcript).toEqual([RETRIED])
})

test("a cancelled or dismissed retry runs nothing and says the command was cancelled", async () => {
  await forEachSequentially([CANCEL_LABEL, DISMISSED, "Retry it"], async (answer) => {
    const h = await pressHarness([answer])
    await h.press()
    expect(await pollUntil(() => h.toasts.length > 0, POLL)).toBe(true)
    expect(h.toasts).toEqual([
      `${commandLabel(RETRY_TASK_COMMAND_NAME)} cancelled; nothing changed.`,
    ])
    expect(h.runs).toEqual([])
  })
})
