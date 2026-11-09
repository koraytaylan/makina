/** A press on a dashboard pane plan button: its dialog, the exact command it runs, and what it shows. */
import { beforeEach, expect, test } from "bun:test"
import { BRIDGE_COMMAND_TOOL, BRIDGE_FACTS_TOOL } from "../src/claude/bridgeProtocol.ts"
import { commandLabel, MOD_REQUEST_COMMAND_NAME } from "../src/claude/commandCatalog.ts"
import {
  CANCEL_LABEL,
  RESUME_CONFIRM_LABEL,
  START_CONFIRM_LABEL,
  STOP_PLAN_CONFIRM_LABEL,
} from "../src/claude/commandConfirm.ts"
import { dashboardPaneModel } from "../src/claude/dashboardPane.ts"
import { FACTS_REGISTRY_NAME } from "../src/claude/modFacts.ts"
import { refreshOpenPane } from "../src/claude/modPane.ts"
import type { ModHookContext } from "../src/claude/modTypes.js"
import { PANE_TITLE } from "../src/claude/paneModel.ts"
import { IMPLEMENT_COMMAND_NAME, STOP_PLAN_COMMAND_TEXT } from "../src/commandText.ts"
import type { DashboardPlan } from "../src/dashboardTypes.ts"
import { registryKey } from "../src/hostRegistry.ts"
import { forEachSequentially } from "../src/sequential.ts"
import { captureMod } from "./claudeBridgeHarness.ts"
import {
  drawPane,
  forgetPaneHolder,
  mcpText,
  paneContext,
  paneReplies,
  planFixture,
} from "./claudeDashboardPaneFixtures.ts"
import { answeringHello, POLL_ATTEMPTS, POLL_INTERVAL_MS, toolResult } from "./claudeMcpHarness.ts"
import {
  answerDialog,
  DISMISSED,
  drawnForm,
  RECORDING_PRESSABLE_ELEMENTS,
} from "./claudeModUiHarness.ts"
import { pollUntil } from "./timing.ts"

/** The slug of the fixture plan every press targets. */
const SLUG = planFixture().slug
/** What the stubbed engine answers a start with. */
const STARTED = `Implementing ${SLUG}; /${STOP_PLAN_COMMAND_TEXT.name} 1 stops it.`
/** The effort the session's settings name, which the press posts before its command. */
const EFFORT = "high"
const POLL = { attempts: POLL_ATTEMPTS, intervalMs: POLL_INTERVAL_MS }
const REFRESH = new AbortController().signal

beforeEach(() => {
  forgetPaneHolder()
  delete (globalThis as Record<symbol, unknown>)[registryKey(FACTS_REGISTRY_NAME)]
})

/** One engine call the press made: a facts post, or a command with its arguments. */
interface EngineCall {
  readonly tool: string
  readonly name?: unknown
  readonly args?: unknown
}

/**
 * A main-chat pane drawn with buttons over `plan`, whose engine answers its pane reads, posts facts
 * and answers any other command with `reply`; the dialog is answered with `answers`.
 */
async function pressHarness(
  plan: Partial<DashboardPlan>,
  answers: readonly (string | null)[],
  reply: Record<string, unknown> = { ok: true, text: STARTED },
) {
  const hooks = captureMod()
  const { ctx, transcript } = paneContext()
  const toasts: string[] = []
  const calls: EngineCall[] = []
  let invalidations = 0
  const replies = paneReplies(dashboardPaneModel([planFixture(plan)]))
  ctx.mcp.call = answeringHello((_server, tool, args) => {
    if (tool === BRIDGE_FACTS_TOOL) {
      calls.push({ tool, args })
      return Promise.resolve(toolResult({ ok: true, changed: true }))
    }
    calls.push({ tool, name: args.name, args: args.args })
    if (args.name === MOD_REQUEST_COMMAND_NAME) {
      return Promise.resolve(mcpText(replies[String(args.args)]))
    }
    return Promise.resolve(toolResult(reply))
  })
  ctx.ui.resolve = () => RECORDING_PRESSABLE_ELEMENTS
  ctx.ui.toast = (text) => {
    toasts.push(text)
  }
  ctx.ui.invalidate = () => {
    invalidations += 1
  }
  ctx.settings.read = () => Promise.resolve({ effortLevel: EFFORT })
  const asked = answerDialog(ctx, answers)
  await refreshOpenPane(ctx, REFRESH)
  calls.length = 0
  const press = async (key: string, $: ModHookContext = ctx) => {
    const onPress = drawnForm(await drawPane(hooks, $), key).onPress as () => void
    onPress()
  }
  return { ctx, calls, asked, toasts, transcript, press, invalidations: () => invalidations }
}

/** The commands the engine was asked to run, apart from the pane's own reads. */
function commandRuns(calls: readonly EngineCall[]) {
  return calls.filter(
    (call) => call.tool === BRIDGE_COMMAND_TOOL && call.name !== MOD_REQUEST_COMMAND_NAME,
  )
}

test("a confirmed start posts the session's facts, runs the typed implement with the slug, shows its line and redraws", async () => {
  const h = await pressHarness({}, [START_CONFIRM_LABEL])
  await h.press(`plan-${SLUG}-start`)
  expect(await pollUntil(() => h.invalidations() > 0, POLL)).toBe(true)
  expect(h.asked).toEqual([
    {
      question: `Start implementing ${SLUG}?`,
      options: [START_CONFIRM_LABEL, CANCEL_LABEL],
      header: PANE_TITLE,
    },
  ])
  expect(h.calls.map((call) => call.tool)).toEqual([
    BRIDGE_FACTS_TOOL,
    BRIDGE_COMMAND_TOOL,
    BRIDGE_COMMAND_TOOL,
  ])
  expect(h.calls[0]?.args).toMatchObject({ model: "sonnet", effort: EFFORT })
  expect(commandRuns(h.calls)).toEqual([
    { tool: BRIDGE_COMMAND_TOOL, name: IMPLEMENT_COMMAND_NAME, args: SLUG },
  ])
  expect(h.calls.at(-1)?.name).toBe(MOD_REQUEST_COMMAND_NAME)
  expect(h.toasts).toEqual([STARTED])
  expect(h.transcript).toEqual([STARTED])
})

test("a confirmed resume runs implement and a confirmed stop runs the typed stop-plan, each for the slug", async () => {
  const resumed = await pressHarness({ execution: "stopped" }, [RESUME_CONFIRM_LABEL])
  await resumed.press(`plan-${SLUG}-resume`)
  expect(await pollUntil(() => resumed.invalidations() > 0, POLL)).toBe(true)
  expect(resumed.asked[0]?.question).toBe(`Resume implementing ${SLUG}?`)
  expect(commandRuns(resumed.calls)).toEqual([
    { tool: BRIDGE_COMMAND_TOOL, name: IMPLEMENT_COMMAND_NAME, args: SLUG },
  ])
  const stopped = await pressHarness({ execution: "running" }, [STOP_PLAN_CONFIRM_LABEL])
  await stopped.press(`plan-${SLUG}-stop`)
  expect(await pollUntil(() => stopped.invalidations() > 0, POLL)).toBe(true)
  expect(stopped.asked[0]).toEqual({
    question: `Stop ${SLUG}? Active work is interrupted and landed work is preserved.`,
    options: [STOP_PLAN_CONFIRM_LABEL, CANCEL_LABEL],
    header: PANE_TITLE,
  })
  expect(commandRuns(stopped.calls)).toEqual([
    { tool: BRIDGE_COMMAND_TOOL, name: STOP_PLAN_COMMAND_TEXT.name, args: SLUG },
  ])
})

test("a cancel, a dismissal or typed text runs nothing and says the command was cancelled", async () => {
  const cancelled = `${commandLabel(IMPLEMENT_COMMAND_NAME)} cancelled; nothing changed.`
  await forEachSequentially([CANCEL_LABEL, DISMISSED, "Start it"], async (answer) => {
    const h = await pressHarness({}, [answer])
    await h.press(`plan-${SLUG}-start`)
    expect(await pollUntil(() => h.toasts.length > 0, POLL)).toBe(true)
    expect(h.toasts).toEqual([cancelled])
    expect(h.calls).toEqual([])
    expect(h.transcript).toEqual([])
  })
})

test("a refused command's own text is shown as a toast and on the transcript, and the pane is read again", async () => {
  const refusal = `/${IMPLEMENT_COMMAND_NAME} did not run: Makina implementation refused: no plan`
  const h = await pressHarness({}, [START_CONFIRM_LABEL], {
    ok: false,
    reason: "command-failed",
    message: refusal,
  })
  await h.press(`plan-${SLUG}-start`)
  expect(await pollUntil(() => h.invalidations() > 0, POLL)).toBe(true)
  expect(h.toasts).toEqual([refusal])
  expect(h.transcript).toEqual([refusal])
  expect(h.calls.at(-1)?.name).toBe(MOD_REQUEST_COMMAND_NAME)
})

test("a second press while the first is in flight runs nothing, and a press after it settles runs again", async () => {
  const h = await pressHarness({}, [START_CONFIRM_LABEL, START_CONFIRM_LABEL])
  await h.press(`plan-${SLUG}-start`)
  await h.press(`plan-${SLUG}-start`)
  expect(await pollUntil(() => h.invalidations() > 0, POLL)).toBe(true)
  expect(h.asked).toHaveLength(1)
  expect(commandRuns(h.calls)).toHaveLength(1)
  await h.press(`plan-${SLUG}-start`)
  expect(await pollUntil(() => h.invalidations() > 1, POLL)).toBe(true)
  expect(commandRuns(h.calls)).toHaveLength(2)
})

test("a press outside the main chat asks nothing and runs nothing", async () => {
  const h = await pressHarness({}, [START_CONFIRM_LABEL])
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
  await h.press(`plan-${SLUG}-start`, role)
  expect(await pollUntil(() => checked, POLL)).toBe(true)
  await Bun.sleep(0)
  expect(h.asked).toEqual([])
  expect(h.calls).toEqual([])
  expect(h.toasts).toEqual([])
})

test("a blocked plan's press asks nothing, runs nothing and shows why its dependencies block it", async () => {
  const blockers = ["0000-base is 'todo'"]
  const h = await pressHarness({ dependencyBlockers: blockers }, [])
  await h.press(`plan-${SLUG}-blocked`)
  expect(await pollUntil(() => h.toasts.length > 0, POLL)).toBe(true)
  const reason = `${SLUG} cannot start yet: ${blockers[0]}`
  expect(h.toasts).toEqual([reason])
  expect(h.transcript).toEqual([reason])
  expect(h.asked).toEqual([])
  expect(h.calls).toEqual([])
})
