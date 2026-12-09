/** A press on an action of the Now tab: its dialog, the exact command it runs, what it shows, and what it refuses to run. */
import { expect, test } from "bun:test"
import {
  APPROVE_COMMAND_NAME,
  CONFIRM_FLAG,
  IMPLEMENT_COMMAND_NAME,
  STOP_PLAN_COMMAND_TEXT,
} from "@makina/core/commandText.ts"
import type { NowAction } from "@makina/core/nowViewTypes.ts"
import { forEachSequentially } from "@makina/core/sequential.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import { BRIDGE_COMMAND_CALL } from "../src/bridgeProtocol.ts"
import {
  commandLabel,
  MOD_REQUEST_COMMAND_NAME,
  RETRY_TASK_COMMAND_NAME,
} from "../src/commandCatalog.ts"
import {
  APPROVE_CONFIRM_LABEL,
  approveQuestion,
  CANCEL_LABEL,
  RESUME_CONFIRM_LABEL,
  RETRY_CONFIRM_LABEL,
  START_CONFIRM_LABEL,
  STOP_PLAN_CONFIRM_LABEL,
} from "../src/commandConfirm.ts"
import { paneLogState } from "../src/modPaneLog.ts"
import { openNowAction } from "../src/modPlanActions.ts"
import { PANE_NOW_TAB, PANE_PLANS_TAB } from "../src/paneDetailView.tsx"
import { PANE_TITLE } from "../src/paneModel.ts"
import {
  forgetPaneHolder,
  paneContext,
  paneModelOf,
  paneReplies,
  planFixture,
  showPlansTab,
} from "./claudeDashboardPaneFixtures.ts"
import { fakeEngine } from "./claudeFakeEngine.ts"
import { POLL_ATTEMPTS, POLL_INTERVAL_MS } from "./claudeMcpHarness.ts"
import { answerDialog, DISMISSED } from "./claudeModUiHarness.ts"

const PLAN = "0007-retry-widget"
const TASK = "t1"
const POLL = { attempts: POLL_ATTEMPTS, intervalMs: POLL_INTERVAL_MS }
/** What the stubbed engine answers any command with. */
const RAN = "The command ran."

/** An action of `kind` with the names it was given. */
function action(kind: NowAction["kind"], names: Partial<NowAction> = {}): NowAction {
  return { kind, label: kind, primary: false, ...names }
}

/** A main-chat pane over a stubbed engine that records each command the press ran, answered with `reply`. */
function harness(
  answers: readonly (string | null)[],
  reply: Record<string, unknown> = { ok: true, text: RAN },
) {
  forgetPaneHolder()
  showPlansTab()
  const { ctx, transcript } = paneContext()
  const toasts: string[] = []
  const runs: { name: unknown; args: unknown }[] = []
  let invalidations = 0
  const replies = paneReplies(paneModelOf([planFixture()]))
  ctx.http.fetch = fakeEngine(({ name, body }) => {
    if (name === BRIDGE_COMMAND_CALL && body.name === MOD_REQUEST_COMMAND_NAME) {
      return replies[String(body.args)]
    }
    if (name === BRIDGE_COMMAND_CALL) {
      runs.push({ name: body.name, args: body.args })
    }
    return { ...reply, changed: true }
  }).services.http.fetch
  ctx.ui.toast = (text) => {
    toasts.push(text)
  }
  ctx.ui.invalidate = () => {
    invalidations += 1
  }
  ctx.settings.read = () => Promise.resolve({ effortLevel: "high" })
  const asked = answerDialog(ctx, answers)
  return { ctx, asked, runs, toasts, transcript, invalidations: () => invalidations }
}

test("a confirmed retry runs the typed retry command for the plan and task, shows its line and redraws", async () => {
  const h = harness([RETRY_CONFIRM_LABEL])
  openNowAction(h.ctx, action("retry", { plan: PLAN, task: TASK }))
  expect(await pollUntil(() => h.invalidations() > 0, POLL)).toBe(true)
  expect(h.asked).toEqual([
    {
      question: `Retry task ${TASK} of ${PLAN} with a fresh budget?`,
      options: [RETRY_CONFIRM_LABEL, CANCEL_LABEL],
      header: PANE_TITLE,
    },
  ])
  expect(h.runs).toEqual([{ name: RETRY_TASK_COMMAND_NAME, args: `${PLAN} ${TASK}` }])
  expect(h.toasts).toEqual([RAN])
  expect(h.transcript).toEqual([RAN])
})

test("a confirmed start, resume and stop run the typed command for the plan's slug", async () => {
  const steps = [
    ["start", START_CONFIRM_LABEL, `Start implementing ${PLAN}?`, IMPLEMENT_COMMAND_NAME],
    ["resume", RESUME_CONFIRM_LABEL, `Resume implementing ${PLAN}?`, IMPLEMENT_COMMAND_NAME],
    [
      "stop",
      STOP_PLAN_CONFIRM_LABEL,
      `Stop ${PLAN}? Active work is interrupted and landed work is preserved.`,
      STOP_PLAN_COMMAND_TEXT.name,
    ],
  ] as const
  await forEachSequentially(steps, async ([kind, label, question, command]) => {
    const h = harness([label])
    openNowAction(h.ctx, action(kind, { plan: PLAN }))
    expect(await pollUntil(() => h.invalidations() > 0, POLL)).toBe(true)
    expect(h.asked[0]?.question).toBe(question)
    expect(h.runs).toEqual([{ name: command, args: PLAN }])
  })
})

test("a confirmed approval runs the typed approval of its target, already confirmed", async () => {
  const target = "plans/widget"
  const h = harness([APPROVE_CONFIRM_LABEL])
  openNowAction(h.ctx, action("approve", { target }))
  expect(await pollUntil(() => h.invalidations() > 0, POLL)).toBe(true)
  expect(h.asked[0]?.question).toBe(approveQuestion(target))
  expect(h.runs).toEqual([{ name: APPROVE_COMMAND_NAME, args: `${target} ${CONFIRM_FLAG}` }])
})

test("a cancelled, dismissed or typed answer runs nothing and says the command was cancelled", async () => {
  await forEachSequentially([CANCEL_LABEL, DISMISSED, "Retry it"], async (answer) => {
    const h = harness([answer])
    openNowAction(h.ctx, action("retry", { plan: PLAN, task: TASK }))
    expect(await pollUntil(() => h.toasts.length > 0, POLL)).toBe(true)
    expect(h.toasts).toEqual([
      `${commandLabel(RETRY_TASK_COMMAND_NAME)} cancelled; nothing changed.`,
    ])
    expect(h.runs).toEqual([])
  })
})

test("an action missing the name its command needs asks nothing and runs nothing", async () => {
  const h = harness([START_CONFIRM_LABEL])
  const nameless = [
    action("approve"),
    action("retry", { plan: PLAN }),
    action("retry", { task: TASK }),
    action("start"),
    action("resume"),
    action("stop"),
    action("log", { plan: PLAN }),
  ]
  for (const press of nameless) {
    openNowAction(h.ctx, press)
  }
  await Bun.sleep(0)
  await Bun.sleep(0)
  expect(h.asked).toEqual([])
  expect(h.runs).toEqual([])
  expect(paneLogState().tabs).toEqual([])
})

test("a second press while the first is in flight runs nothing more", async () => {
  const h = harness([RETRY_CONFIRM_LABEL, RETRY_CONFIRM_LABEL])
  const press = action("retry", { plan: PLAN, task: TASK })
  openNowAction(h.ctx, press)
  openNowAction(h.ctx, press)
  expect(await pollUntil(() => h.invalidations() > 0, POLL)).toBe(true)
  expect(h.asked).toHaveLength(1)
  expect(h.runs).toHaveLength(1)
})

test("a press outside the main chat asks nothing and runs nothing", async () => {
  const h = harness([RETRY_CONFIRM_LABEL])
  let checked = false
  const role = {
    ...h.ctx,
    env: {
      get: () => {
        checked = true
        return Promise.resolve("role rules")
      },
    },
  }
  openNowAction(role, action("retry", { plan: PLAN, task: TASK }))
  expect(await pollUntil(() => checked, POLL)).toBe(true)
  await Bun.sleep(0)
  expect(h.asked).toEqual([])
  expect(h.runs).toEqual([])
})

test("a refused command's own text is shown as a toast and on the transcript", async () => {
  const refusal = `/${RETRY_TASK_COMMAND_NAME} did not run: no failed task`
  const h = harness([RETRY_CONFIRM_LABEL], {
    ok: false,
    reason: "command-failed",
    message: refusal,
  })
  openNowAction(h.ctx, action("retry", { plan: PLAN, task: TASK }))
  expect(await pollUntil(() => h.invalidations() > 0, POLL)).toBe(true)
  expect(h.toasts).toEqual([refusal])
  expect(h.transcript).toEqual([refusal])
})

test("the log action opens the task's detail tab and the plans action selects the Plans tab, with no command run", async () => {
  const h = harness([])
  openNowAction(h.ctx, action("log", { plan: PLAN, task: TASK }))
  expect(paneLogState().tabs).toEqual([{ plan: PLAN, task: TASK }])
  expect(paneLogState().active).not.toBe(PANE_NOW_TAB)
  openNowAction(h.ctx, action("plans"))
  expect(paneLogState().active).toBe(PANE_PLANS_TAB)
  await Bun.sleep(0)
  expect(h.runs).toEqual([])
  expect(h.asked).toEqual([])
})
