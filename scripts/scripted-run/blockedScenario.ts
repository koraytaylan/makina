/**
 * A plan its dependency keeps from starting, pressed on the dashboard pane's Plans tab: a second plan
 * depends on the fixture plan, its row draws a blocked button, and a press says why and starts nothing.
 */

import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { LiveSession, PLAN_SLUG, pollUntil, rebuildFixture, run } from "./liveSession.ts"
import { roleScripts } from "./roleScripts.ts"
import type { Scenario } from "./scenarios.ts"
import { startScriptedModel } from "./scriptedModel.ts"
import { waitFor } from "./stopScenarios.ts"

const BLOCKED_SLUG = "0002-numeric-follow-up"
const BLOCKED_BUTTON = "[ blocked ]"
/** From the button's opening bracket to a cell of its label, one-based: the bracket itself is not pressable. */
const BLOCKED_LABEL_OFFSET = "[ bl".length
/** The press's reason: the fixture has no roll-up board, so the dependency has no record there. */
const REASON = `${BLOCKED_SLUG} cannot start yet: ${PLAN_SLUG} has no completion record in docs/plans/STATUS.md`
/** The label of the pane's Plans tab, with the plan count after it. */
const PLANS_TAB = /Plans \d+/u
/** The rule that parts the transcript from the docked pane at its right. */
const PANE_EDGE = "│"
const PRESS_TIMEOUT_MS = 60_000
const PRESS_SETTLE_MS = 2500

/** Commits a second plan that depends on the fixture plan. */
async function commitDependentPlan(repo: string): Promise<void> {
  const directory = join(repo, "docs", "plans", BLOCKED_SLUG)
  await mkdir(directory, { recursive: true })
  await writeFile(
    join(directory, "PLAN.md"),
    `---\nobjective: Build on the numeric toolkit\nstatus: todo\ndepends_on: [${PLAN_SLUG}]\ntoolchains: [bun, git]\n---\n# Plan\n`,
  )
  await writeFile(join(directory, "STATUS.md"), "---\nstatus: todo\n---\n# Plan 0002 — Follow-up\n")
  run(["git", "add", "-A"], repo)
  run(["git", "commit", "-q", "-m", `docs(plans): approve ${BLOCKED_SLUG}`], repo)
}

/** The screen cell of the blocked button's label, one-based, or undefined while none is drawn. */
function blockedCell(session: LiveSession): { column: number; row: number } | undefined {
  const lines = session.screen().split("\n")
  const row = lines.findIndex((line) => line.includes(BLOCKED_BUTTON))
  if (row < 0) {
    return undefined
  }
  return {
    column: (lines[row] ?? "").indexOf(BLOCKED_BUTTON) + BLOCKED_LABEL_OFFSET,
    row: row + 1,
  }
}

/** The screen cell of the Plans tab's label, one-based, or undefined while none is drawn. */
function plansTabCell(session: LiveSession): { column: number; row: number } | undefined {
  const lines = session.screen().split("\n")
  const row = lines.findIndex((line) => PLANS_TAB.test(line))
  if (row < 0) {
    return undefined
  }
  return { column: (lines[row] ?? "").search(PLANS_TAB) + 1, row: row + 1 }
}

/** Presses the Plans tab until the plan rows draw their buttons. */
async function openPlansTab(session: LiveSession): Promise<boolean> {
  return await pollUntil(PRESS_TIMEOUT_MS, async () => {
    if (blockedCell(session) !== undefined) {
      return true
    }
    const cell = plansTabCell(session)
    if (cell !== undefined) {
      session.click(cell.column, cell.row)
    }
    await Bun.sleep(PRESS_SETTLE_MS)
    return false
  })
}

/** The transcript beside the pane, its lines joined at single spaces so a wrapped line reads whole. */
function joinedTranscript(session: LiveSession): string {
  return session
    .screen()
    .split("\n")
    .map((line) => line.split(PANE_EDGE)[0] ?? "")
    .join(" ")
    .replaceAll(/\s+/gu, " ")
}

/** Presses the blocked button until its reason shows. */
async function pressBlocked(session: LiveSession): Promise<boolean> {
  let clicks = 0
  return await pollUntil(PRESS_TIMEOUT_MS, async () => {
    if (joinedTranscript(session).includes(REASON)) {
      return true
    }
    const cell = blockedCell(session)
    if (cell !== undefined) {
      session.click(cell.column, cell.row)
    }
    await Bun.sleep(PRESS_SETTLE_MS)
    clicks += 1
    await session.frame(`after-click-${clicks}`)
    return false
  })
}

const blockedFromPane: Scenario = async (root) => {
  const repo = await rebuildFixture(root)
  await commitDependentPlan(repo)
  const model = startScriptedModel(roleScripts([]))
  const session = new LiveSession({ root, modelUrl: model.url, tag: "blocked-plan" }, repo)
  const failures: string[] = []
  try {
    await session.start()
    await session.command("/makina")
    await waitFor("the Plans tab", () => plansTabCell(session) !== undefined)
    if (!(await openPlansTab(session))) {
      failures.push(`the Plans tab never drew its buttons:\n${session.screen()}`)
    }
    await waitFor("the blocked button", () => blockedCell(session) !== undefined)
    await session.frame("blocked")
    if (!(await pressBlocked(session))) {
      failures.push(`the blocked press never showed its reason:\n${session.screen()}`)
    }
    await session.frame("explained")
    if ((await session.phase()) !== "none") {
      failures.push("a blocked press started a run")
    }
    if (model.requests.size > 0) {
      failures.push(`a blocked press reached the model: ${[...model.requests.keys()].join(", ")}`)
    }
  } finally {
    await session.kill()
    model.stop()
  }
  return failures
}

export { blockedFromPane }
