/**
 * A rejected task whose architect will not change it: the host must take the rejection to that same
 * architect, then put the dispute to a plan amendment architect, give the work one fresh review
 * told of that architect's ruling when it leaves the contract as it stands, and fail the task when
 * that review rejects the same work again.
 */

import { readFileSync } from "node:fs"
import { join } from "node:path"
import { PLAN_SLUG } from "./liveSession.ts"
import {
  ARCHITECT_PACKET,
  DEVELOPER_FAILURE,
  DEVELOPER_PACKET,
  developerReply,
  fenced,
  REVIEWER_PACKET,
  roleScripts,
  solutionSteps,
  taskOf,
} from "./roleScripts.ts"
import { finishRun, openRun, type Scenario } from "./scenarios.ts"
import type { ScriptChooser } from "./scriptedModel.ts"

const TASK = "roman-numerals"
const AMENDMENT_ROLE = `amendment:${TASK}`
const AMENDMENT_PACKET = `You are the host-authorized plan amendment architect for task ${TASK}.`
const AMENDMENT_REPLY = "I made no amendment: the approved contract stands."
const FAILURE_CAUSE = "Review rejected again the work its architect stands by"
const DISPUTE_NOTE = "These findings are disputed."
const DISPUTE_RULE = "when the work is defective, the contract is not."
const REVIEW_CORRECTION = "Independent review rejected the work below."
const REJECTION = {
  verdict: "REJECT",
  findings: [{ title: "the proof is weaker than the contract", severity: "major" }],
}

/** What the scripted roles were shown that the scenario judges afterwards. */
interface Shown {
  /** Whether a reviewer of the task was handed the amendment architect's ruling on its findings. */
  dispute: boolean
}

/** Scripts the one task; every other task and role follows the ordinary run. */
function noProgressScripts(shown: Shown): ScriptChooser {
  const ordinary = roleScripts([])
  return (firstUserText) => {
    if (firstUserText.includes(AMENDMENT_PACKET)) {
      return { role: AMENDMENT_ROLE, steps: [], reply: AMENDMENT_REPLY }
    }
    const developer = DEVELOPER_PACKET.exec(firstUserText)?.[1]
    if (developer !== undefined && taskOf(developer) === TASK) {
      return { role: `developer:${TASK}`, steps: [], reply: fenced(DEVELOPER_FAILURE) }
    }
    const reviewer = REVIEWER_PACKET.exec(firstUserText)?.[1]
    if (reviewer !== undefined && taskOf(reviewer) === TASK) {
      shown.dispute ||= firstUserText.includes(DISPUTE_NOTE)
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
  const shown: Shown = { dispute: false }
  const open = await openRun(root, "rejected-work", noProgressScripts(shown))
  const { model, session } = open
  const { repo } = session
  await finishRun(open)
  const failures: string[] = []
  if (!failureReason(repo).includes(FAILURE_CAUSE)) {
    failures.push(`the task did not fail on its refused dispute: ${failureReason(repo)}`)
  }
  const starts = model.starts.get(`architect:${TASK}`) ?? 0
  if (starts !== 1) {
    failures.push(`architect:${TASK} started ${starts} times, not once`)
  }
  const told = (role: string, words: string) =>
    model.lastTexts.some((entry) => entry.role === role && entry.text.includes(words))
  if (!told(`architect:${TASK}`, REVIEW_CORRECTION)) {
    failures.push("the architect's own conversation never received the review's findings")
  }
  // The role exists only for the amendment packet, so its start is the dispute reaching it.
  const amendments = model.starts.get(AMENDMENT_ROLE) ?? 0
  if (amendments !== 1) {
    failures.push(`the plan amendment architect started ${amendments} times, not once`)
  }
  if (!shown.dispute) {
    failures.push("no reviewer of the disputed work was told of the amendment architect's ruling")
  }
  if (!failureReason(repo).includes(DISPUTE_RULE)) {
    failures.push("the saved failure does not carry the dispute the amendment architect judged")
  }
  return failures
}

export { rejectedWorkResubmitted }
