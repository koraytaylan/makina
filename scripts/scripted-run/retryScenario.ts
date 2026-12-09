/**
 * A failed task retried from its row in the pane's Now tab while its run is live: the task fails at its architect, the
 * person presses its retry button and confirms, and the run takes the task back, lands it and the plan.
 */

import { readFileSync } from "node:fs"
import { type LiveSession, pollUntil } from "./liveSession.ts"
import {
  ARCHITECT_PACKET,
  DEVELOPER_FAILURE,
  DEVELOPER_PACKET,
  developerReply,
  fenced,
  roleScripts,
  solutionSteps,
  taskOf,
} from "./roleScripts.ts"
import { finishRun, openRun, type Scenario } from "./scenarios.ts"
import type { ScriptChooser } from "./scriptedModel.ts"
import { holdingGate, waitFor } from "./stopScenarios.ts"

const TASK = "roman-numerals"
/** The task held at its developer's first step, so the run is still live when the retry lands. */
const HELD_ROLE = "developer:interval-algebra"
const HELD_STEP = 1
/** The button of a failed task's row in the Now tab: `retry` and the task's number. */
const RETRY_BUTTON = "[ retry "
/** From the button's opening bracket to a cell of its label, one-based: the bracket itself is not pressable. */
const RETRY_LABEL_OFFSET = "[ re".length
const RETRY_QUESTION = `Retry task ${TASK}`
const RETRIED = `Retrying ${TASK}`
const PRESS_TIMEOUT_MS = 60_000
const PRESS_SETTLE_MS = 2500
const ARCHITECT_FAILURE = {
  status: "FAILED",
  summary: "Changed nothing.",
  attempted: ["Read the packet"],
  reason: "A structural blocker",
  failed: ["The packet"],
}

/** The task's developer fails, its first architect fails with no edit, and its second solves it. */
function retryScripts(): ScriptChooser {
  const ordinary = roleScripts([])
  let architects = 0
  return (firstUserText) => {
    const developer = DEVELOPER_PACKET.exec(firstUserText)?.[1]
    if (developer !== undefined && taskOf(developer) === TASK) {
      return { role: `developer:${TASK}`, steps: [], reply: fenced(DEVELOPER_FAILURE) }
    }
    const architect = ARCHITECT_PACKET.exec(firstUserText)?.[1]
    if (architect !== undefined && taskOf(architect) === TASK) {
      architects += 1
      if (architects === 1) {
        return { role: `architect:${TASK}`, steps: [], reply: fenced(ARCHITECT_FAILURE) }
      }
      return {
        role: `architect:${TASK}`,
        steps: solutionSteps(architect),
        reply: developerReply(TASK),
      }
    }
    return ordinary(firstUserText)
  }
}

/** The task's saved stage, from the run's checkpoint. */
function savedStage(session: LiveSession): string | undefined {
  try {
    const checkpoint = JSON.parse(readFileSync(session.statePath(), "utf8")) as {
      tasks: Partial<Record<string, { stage?: string }>>
    }
    return checkpoint.tasks[TASK]?.stage
  } catch {
    return undefined
  }
}

/** The screen cell of the retry button's label, one-based, or undefined while none is drawn. */
function retryCell(session: LiveSession): { column: number; row: number } | undefined {
  const lines = session.screen().split("\n")
  const row = lines.findIndex((line) => line.includes(RETRY_BUTTON))
  if (row < 0) {
    return undefined
  }
  return {
    column: (lines[row] ?? "").indexOf(RETRY_BUTTON) + RETRY_LABEL_OFFSET,
    row: row + 1,
  }
}

/** Presses the retry button until its dialog opens, then confirms with its first option. */
async function pressRetry(session: LiveSession): Promise<void> {
  let clicks = 0
  const asked = await pollUntil(PRESS_TIMEOUT_MS, async () => {
    if (session.screen().includes(RETRY_QUESTION)) {
      return true
    }
    const cell = retryCell(session)
    if (cell !== undefined) {
      session.click(cell.column, cell.row)
    }
    await Bun.sleep(PRESS_SETTLE_MS)
    clicks += 1
    await session.frame(`after-click-${clicks}`)
    return false
  })
  if (!asked) {
    throw new Error(`the retry dialog never opened:\n${session.screen()}`)
  }
  await session.frame("retry-dialog")
  session.key("Enter")
}

const retryFromPane: Scenario = async (root) => {
  const held = holdingGate((role, step) => role === HELD_ROLE && step === HELD_STEP)
  const open = await openRun(root, "retry-task", retryScripts())
  const { model, session } = open
  model.setGate(held.gate)
  await waitFor(`${TASK} failed`, () => savedStage(session) === "failed")
  await waitFor("the retry button", () => retryCell(session) !== undefined)
  await session.frame("failed")
  await pressRetry(session)
  await waitFor("the retry's answer", () => session.screen().includes(RETRIED))
  await session.frame("retried")
  held.release()
  const failures = await finishRun(open)
  const architects = model.starts.get(`architect:${TASK}`) ?? 0
  if (architects !== 2) {
    failures.push(`architect:${TASK} started ${architects} times, not twice`)
  }
  return failures
}

export { retryFromPane }
