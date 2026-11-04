/** Independent plan and integration reviews of a planning run, with a read-only scope the reviewer must leave unchanged. */

import { planningSnapshot } from "./planningFiles.ts"
import { type PlanningFinding, planningFindings } from "./planningFindings.ts"
import { planningReviewPrompt } from "./planningPrompts.ts"
import { role } from "./planningRole.ts"
import type { PlanningState } from "./planningState.ts"
import type { PlanBrief, PlanningRun } from "./planningTypes.ts"
import { PLAN_RECORDS_ROOT, planRecordDir } from "./planPaths.ts"

async function review(
  state: PlanningState,
  parent: string,
  run: PlanningRun,
  context: { plan?: PlanBrief; feedback?: string; evidence?: string } = {},
): Promise<PlanningFinding[]> {
  const { plan, feedback = "", evidence = "" } = context
  // Validation and correction share one scope so they cannot drift apart.
  let choice3: PlanBrief[]
  if (plan) {
    choice3 = [plan]
  } else {
    choice3 = run.record.plans
  }
  const plans = choice3
  let scope: string
  if (plan) {
    scope = planRecordDir(plan.slug)
  } else {
    scope = PLAN_RECORDS_ROOT
  }
  const before = await planningSnapshot(run.record.directory, scope)
  const assertUnchanged = async (): Promise<void> => {
    if (before !== (await planningSnapshot(run.record.directory, scope))) {
      throw new Error("planning reviewer mutated its read-only review scope")
    }
  }
  let choice4: string
  if (plan) {
    choice4 = `Architect review: ${plan.slug}`
  } else {
    choice4 = "Architect review: plan integration"
  }
  const reply = await role(state, parent, run, {
    title: choice4,
    prompt: planningReviewPrompt(run.record, state.toolCalling, { plan, feedback, evidence }),
    review: { plans, assertUnchanged },
  })
  // Fail the whole run, not just this pass: a scope mutation observed after the role
  // settled (for example during its interruption) must never become authoring feedback.
  try {
    await assertUnchanged()
  } catch (error) {
    run.controller.abort(error)
    throw error
  }
  return planningFindings(reply, plans)
}

export { review }
