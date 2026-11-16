/** The packets of a plan gate correction: the architect that corrects the plan tree and the reviewer that judges the correction. */

import { MAKINA_PERMISSIONS, permissionCallName } from "./permissions.ts"
import { verdictContract } from "./prompts.ts"
import { planContext } from "./promptsInputs.ts"
import { architectExecutionRules, reviewExecutionRules } from "./promptsRules.ts"
import type { Plan, ToolCalling } from "./types.ts"

/** What both correction packets name: the plan, its checkout and the gates that failed there. */
interface CorrectionPacketInput {
  plan: Plan
  /** The plan checkout, holding every landed task. */
  root: string
  toolCalling: ToolCalling
  failures: readonly FailingPlanGate[]
}

/** One failing plan gate, as the correction's roles read it. */
interface FailingPlanGate {
  name: string
  command: string
  /** The gate's bounded output. */
  output: string
}

/** The failing gates as both correction packets name them. */
function failingGateSection(failures: readonly FailingPlanGate[]): string {
  return failures
    .map((failure) => `## ${failure.name}\nCommand: ${failure.command}\n${failure.output}`)
    .join("\n\n")
}

/** How the correction architect's packet opens. */
const PLAN_GATE_CORRECTION_LEAD = "You are the factory architect correcting the combined tree"

/** How the correction reviewer's packet opens. */
const PLAN_GATE_CORRECTION_REVIEW_LEAD =
  "You are the factory reviewer for one correction of the combined tree"

/** The rule both roles hold a correction to. */
const CORRECTION_RULE =
  "A correction changes project files only as far as the failing gates require. It never deletes, skips, silences or weakens a test, check, lint rule or assertion, never changes behaviour the approved plan records require, and never edits the plan records."

/** The packet of the architect that corrects the combined plan tree until its failing gates pass. */
function planGateCorrectionPacket(
  input: CorrectionPacketInput,
  rejection: string | undefined,
): string {
  const verify = permissionCallName(input.toolCalling, MAKINA_PERMISSIONS.verify)
  let earlier = ""
  if (rejection !== undefined) {
    earlier = `\n\n# An earlier correction was rejected and discarded\nIndependent review rejected the previous correction of these gates, and the host returned the checkout to the tree the gates judged. Do not repeat what it rejected:\n${rejection}`
  }
  return `${PLAN_GATE_CORRECTION_LEAD} of plan ${input.plan.slug}, running as an isolated subagent. Every task of the plan has landed on the plan branch, and the plan's repo-wide gates fail on the combined tree. Your working directory is the plan checkout: ${input.root}.

${planContext(input.plan, input.root)}

# Failing plan gates
${failingGateSection(input.failures)}

# Your work
Correct the project files in this checkout so every gate above passes. A gate that checks in layers shows only its first failure: run it again after each correction through ${verify} and keep correcting until it passes whole. ${CORRECTION_RULE} When a gate can only pass by changing what the approved records require, change nothing for it and say so in your report.
Do not commit, stage, switch branches or run any other Git mutation: the host judges the checkout you leave, has a fresh reviewer judge your change, commits it and runs every plan gate again.${earlier}

${architectExecutionRules(input.toolCalling)}

Reply with a short report: what failed, what you changed in which files, and each gate's last result.`
}

/** The packet of the fresh reviewer that judges one correction's diff. */
function planGateCorrectionReviewPacket(input: CorrectionPacketInput, diff: string): string {
  return `${PLAN_GATE_CORRECTION_REVIEW_LEAD} of plan ${input.plan.slug}, running as an isolated subagent. Judge, do not build: you cannot modify the working tree, and raw shell is denied. Your working directory is the plan checkout: ${input.root}.

${planContext(input.plan, input.root)}

# What was corrected
The plan's repo-wide gates failed on the combined tree, and an architect changed the tree so they pass. The host runs every plan gate again after your verdict, so whether the gates now pass is not yours to judge.

# The gates that failed
${failingGateSection(input.failures)}

# Correction under review
\`\`\`diff
${diff}
\`\`\`

Verify: ${CORRECTION_RULE} Every changed line must serve one of the failing gates above; a change that serves none is a collateral edit. REJECT with one finding per defect class when any of this does not hold; otherwise ACCEPT with no findings.

${reviewExecutionRules(input.toolCalling)}

${verdictContract()}`
}

export type { CorrectionPacketInput, FailingPlanGate }
export {
  PLAN_GATE_CORRECTION_LEAD,
  PLAN_GATE_CORRECTION_REVIEW_LEAD,
  planGateCorrectionPacket,
  planGateCorrectionReviewPacket,
}
