/**
 * A rejected task whose architect will not change it: the host must take the rejection to that same
 * architect and then stop, with no further gates, review or architect.
 */

import { readFileSync } from "node:fs"
import { join } from "node:path"
import { PLAN_SLUG } from "./liveSession.ts"
import {
  DEVELOPER_PACKET,
  developerReply,
  REVIEWER_PACKET,
  roleScripts,
  solutionSteps,
  taskOf,
} from "./roleScripts.ts"
import { finishRun, openRun, type Scenario } from "./scenarios.ts"
import type { ScriptChooser } from "./scriptedModel.ts"

const TASK = "roman-numerals"
const ARCHITECT_PACKET = /You are the task architect[\s\S]*?task worktree: (\S+?)\.?\s/u
const STALL_CAUSE = "No further architect was started"
const REVIEW_CORRECTION = "Independent review rejected the work below."
const DEVELOPER_FAILURE = {
  status: "FAILED",
  summary: "The packet cannot be met by a developer.",
  attempted: ["Read the packet"],
  reason: "A structural blocker",
  failed: ["The packet"],
}
const REJECTION = {
  verdict: "REJECT",
  findings: [{ title: "the proof is weaker than the contract", severity: "major" }],
}

/** A reply as one fenced JSON block. */
function fenced(value: unknown): string {
  return `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``
}

/** Scripts the one task; every other task and role follows the ordinary run. */
function noProgressScripts(): ScriptChooser {
  const ordinary = roleScripts([])
  return (firstUserText) => {
    const developer = DEVELOPER_PACKET.exec(firstUserText)?.[1]
    if (developer !== undefined && taskOf(developer) === TASK) {
      return { role: `developer:${TASK}`, steps: [], reply: fenced(DEVELOPER_FAILURE) }
    }
    const reviewer = REVIEWER_PACKET.exec(firstUserText)?.[1]
    if (reviewer !== undefined && taskOf(reviewer) === TASK) {
      return { role: `reviewer:${TASK}`, steps: [], reply: fenced(REJECTION) }
    }
    const architect = ARCHITECT_PACKET.exec(firstUserText)?.[1]
    if (architect !== undefined) {
      // Past its steps every later turn answers COMPLETE with no edit, the correction's turn too.
      return {
        role: `architect:${taskOf(architect)}`,
        steps: solutionSteps(architect),
        reply: developerReply(taskOf(architect)),
      }
    }
    return ordinary(firstUserText)
  }
}

/** The saved failure of the scripted task, from the run's checkpoint. */
function failureReason(repo: string): string {
  const state = join(repo, ".makina", "factory", PLAN_SLUG, "state.json")
  const checkpoint = JSON.parse(readFileSync(state, "utf8")) as {
    tasks: Partial<Record<string, { failureReason?: string }>>
  }
  return checkpoint.tasks[TASK]?.failureReason ?? ""
}

const rejectedWorkResubmitted: Scenario = async (root) => {
  const open = await openRun(root, "rejected-work", noProgressScripts())
  const { model, session } = open
  const { repo } = session
  await finishRun(open)
  const failures: string[] = []
  if (!failureReason(repo).includes(STALL_CAUSE)) {
    failures.push(`the task did not stop on its stall: ${failureReason(repo)}`)
  }
  for (const role of [`architect:${TASK}`, `reviewer:${TASK}`]) {
    const starts = model.starts.get(role) ?? 0
    if (starts !== 1) {
      failures.push(`${role} started ${starts} times, not once`)
    }
  }
  const told = model.lastTexts.filter(({ role }) => role === `architect:${TASK}`)
  if (!told.some(({ text }) => text.includes(REVIEW_CORRECTION))) {
    failures.push("the architect's own conversation never received the review's findings")
  }
  return failures
}

export { rejectedWorkResubmitted }
