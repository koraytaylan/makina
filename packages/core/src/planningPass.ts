/** Plan authoring passes: structural, readiness and review feedback drive each plan's bounded rounds, and each plan's packets must be delegated. */
import { mkdir, readdir } from "node:fs/promises"
import { join } from "node:path"
import { countOf } from "./countText.ts"
import { errorMessage } from "./errorMessage.ts"
import { excerpt } from "./excerpt.ts"
import { planRecordPrefix } from "./executionContract.ts"
import { EXECUTION_FIXTURE_DIRECTORY } from "./executionFields.ts"
import { verifyPlanningExecution } from "./feasibility.ts"
import { unlessMissing } from "./fsPath.ts"
import { holdGateSlotLimit } from "./gateSlots.ts"
import { ignoreRejection } from "./noop.ts"
import { validatePlan } from "./plan.ts"
import { safePlanningParents } from "./planningBranch.ts"
import { commitPlanningFiles, planDocumentPaths } from "./planningFiles.ts"
import { findingMessages, PlanningBudgetError, type PlanningFinding } from "./planningFindings.ts"
import { planAuthorPrompt } from "./planningPrompts.ts"
import { savePlanningRecord } from "./planningRecords.ts"
import { review } from "./planningReview.ts"
import { replyExcerpt, role } from "./planningRole.ts"
import type { PlanningState } from "./planningState.ts"
import type { PlanBrief, PlanningRun } from "./planningTypes.ts"
import { initialPlanningIssues, sameDependencies } from "./planningValidation.ts"
import { planDirPath, planRecordDir, TASK_PACKETS_DIRECTORY } from "./planPaths.ts"
import { roleMilestone } from "./sessionActivity.ts"
import type { Plan } from "./types.ts"

/**
 * One architect pass: `origin` is the corrective feedback that started this plan's
 * authoring (empty for initial authoring); `feedback` is what this pass's architect
 * receives: the originating corrective findings on round 0, then the previous round's
 * validation, readiness or review result; `reviewed` is the most recent independent
 * plan review's findings, empty until a review of this plan has rejected it; `earlier` is
 * every finding of the reviews before that one, kept so a correction never undoes a fix.
 */
interface PlanPass {
  origin: string
  feedback: string
  reviewed: readonly PlanningFinding[]
  earlier: readonly PlanningFinding[]
  round: number
}

/** The characters of one plan's last findings the batch's record keeps for its repair. */
const UNRESOLVED_CHARACTERS = 6000

/** The most earlier-round findings a pass carries, newest kept, so the ledger stays bounded. */
const LEDGER_FINDINGS = 16
/** The characters of one earlier finding a pass carries; the latest review's findings stay whole. */
const LEDGER_FINDING_CHARACTERS = 700

/**
 * The findings of earlier review rounds, as one section for a fresh architect or reviewer. Each
 * names one instance of a defect, so each must stay corrected in every file its claim, design or
 * number appears in; without this ledger a later round only sees the latest findings and a
 * correction can reintroduce, or leave half done, what an earlier round settled.
 */
function earlierRounds(pass: Pick<PlanPass, "reviewed" | "earlier">): string {
  const latest = new Set(pass.reviewed.map((finding) => finding.message))
  const lines = pass.earlier
    .filter((finding) => !latest.has(finding.message))
    .slice(-LEDGER_FINDINGS)
    .map((finding) => `- ${excerpt(finding.message, LEDGER_FINDING_CHARACTERS)}`)
  if (lines.length === 0) {
    return ""
  }
  return `Findings of earlier review rounds; each must stay corrected in every file its claim, design or number appears in:\n${lines.join("\n")}`
}

/** The ledger after a review rejected the plan again: what was latest joins the earlier findings. */
function retireFindings(pass: Pick<PlanPass, "reviewed" | "earlier">): PlanningFinding[] {
  const kept = new Set(pass.earlier.map((finding) => finding.message))
  return [...pass.earlier, ...pass.reviewed.filter((finding) => !kept.has(finding.message))]
}

/**
 * Feedback for a pass's architect and per-plan reviewer: every fresh session still
 * receives the originating corrective findings losslessly beside the latest feedback.
 */
function passFeedback(
  pass: Pick<PlanPass, "origin" | "feedback" | "reviewed" | "earlier">,
): string {
  let text = pass.feedback
  if (pass.origin && pass.origin !== pass.feedback) {
    text = `Corrective findings this plan must still resolve: ${pass.origin}\nThis pass: ${pass.feedback}`
  }
  const earlier = earlierRounds(pass)
  if (earlier) {
    return `${text}\n${earlier}`
  }
  return text
}

/**
 * Prior findings for a pass's per-plan reviewer. A plan no reviewer has audited yet,
 * with no originating corrective findings, gets a full initial review even when host
 * validation or readiness rejected an earlier pass: unaudited work is never "prior work"
 * a corrective pass may trust. Otherwise the reviewer receives the architect's feedback
 * plus the latest review findings a later host check would otherwise have displaced.
 */
function reviewFeedback(pass: PlanPass): string {
  if (!(pass.origin || pass.reviewed.length > 0)) {
    return ""
  }
  const feedback = passFeedback(pass)
  const latest = JSON.stringify(pass.reviewed)
  if (pass.reviewed.length === 0 || latest === pass.feedback) {
    return feedback
  }
  return `${feedback}\nLatest independent review findings: ${latest}`
}

/** Keep what a plan's spent budget left unresolved in the batch's record, for the repair that follows. */
async function recordUnresolved(run: PlanningRun, slug: string, findings: string): Promise<void> {
  const entry = `${slug}: ${excerpt(findings, UNRESOLVED_CHARACTERS)}`
  run.record.unresolved = [run.record.unresolved, entry].filter(Boolean).join("\n")
  await savePlanningRecord(run.record)
}

async function authorPlan(
  state: PlanningState,
  request: { parent: string; run: PlanningRun; plan: PlanBrief; feedback: string },
): Promise<void> {
  const { parent, run, plan, feedback } = request
  const path = planDirPath(run.record.directory, plan.slug)
  await safePlanningParents(
    run.record.directory,
    `${planRecordDir(plan.slug)}/${TASK_PACKETS_DIRECTORY}`,
  )
  await mkdir(join(path, TASK_PACKETS_DIRECTORY), { recursive: true })
  await planPass(state, {
    parent,
    run,
    plan,
    pass: {
      origin: feedback,
      feedback,
      reviewed: [],
      earlier: [],
      round: 0,
    },
  })
}

/** The last thing that rejected a plan's pass, in plain words: the review's findings, else the check's own words. */
function lastRejection(pass: PlanPass): string {
  if (pass.feedback === JSON.stringify(pass.reviewed)) {
    return findingMessages(pass.reviewed)
  }
  return pass.feedback
}

/**
 * Say which round a plan's pass is on, or record its last findings and fail once it spent them all.
 * @throws {PlanningBudgetError} When the plan's review budget is spent.
 */
async function openRound(run: PlanningRun, plan: PlanBrief, pass: PlanPass): Promise<void> {
  const rounds = run.config.planCriticIterations
  if (pass.round >= rounds) {
    await recordUnresolved(run, plan.slug, passFeedback(pass))
    throw new PlanningBudgetError(
      `plan review budget exhausted for ${plan.slug}: ${pass.feedback}`,
      `${plan.slug} still failed after ${countOf(rounds, "round")}: ${lastRejection(pass)}`,
    )
  }
  if (pass.round > 0) {
    run.card?.step({ kind: "correcting", slug: plan.slug, round: pass.round + 1, rounds })
  }
}

async function planPass(
  state: PlanningState,
  request: { parent: string; run: PlanningRun; plan: PlanBrief; pass: PlanPass },
): Promise<void> {
  const { parent, run, plan, pass } = request
  await openRound(run, plan, pass)
  const files = planDocumentPaths(plan.slug)
  // The same prefix fixture validation enforces, so the allowance cannot drift from it.
  const recordPrefix = await planRecordPrefix(run.record.directory, {
    dir: planDirPath(run.record.directory, plan.slug),
  })
  const reply = await role(state, parent, run, {
    title: `Architect: ${plan.slug}`,
    prompt: planAuthorPrompt(run.record, plan, passFeedback(pass), {
      toolCalling: state.toolCalling,
      gates: run.config.gates,
    }),
    plan,
    files: [...files, `${recordPrefix}${EXECUTION_FIXTURE_DIRECTORY}**`],
    forwardAttachments: true,
  })
  run.controller.signal.throwIfAborted()
  await commitPlanningFiles(state, run, files, `docs(plans): architect ${plan.slug}`)
  await requireDelegatedPackets(run, plan, reply)
  const { plan: validated, issues } = await validatePlan(
    planDirPath(run.record.directory, plan.slug),
  )
  let feedback = ""
  let { reviewed, earlier } = pass
  if (!validated) {
    feedback = `Structural validation failed: ${issues.join("; ")}`
  } else if (sameDependencies(validated.dependsOn, plan.dependsOn)) {
    const initialIssues = await initialPlanningIssues(validated, run.config, run.record.directory)
    if (initialIssues.length > 0) {
      feedback = `Static readiness failed:\n${initialIssues.join("\n")}`
    } else {
      const outcome = await readinessFeedback(state, parent, run, { plan, validated, pass })
      ;({ feedback } = outcome)
      if (outcome.findings.length > 0) {
        earlier = retireFindings(pass)
        reviewed = outcome.findings
      }
    }
    if (!feedback) {
      return
    }
  } else {
    feedback = `Restore agreed plan dependencies: ${JSON.stringify(plan.dependsOn)}`
  }
  await planPass(state, {
    parent,
    run,
    plan,
    pass: {
      origin: pass.origin,
      feedback,
      reviewed,
      earlier,
      round: pass.round + 1,
    },
  })
}

/**
 * Prove execution readiness, then review the plan with that evidence; empty feedback
 * accepts the plan and `findings` are the review's findings, none when the feedback is a readiness failure. Only a
 * readiness failure becomes authoring feedback: review infrastructure faults are host
 * failures that propagate with their real cause instead of spending an architect round.
 */
async function readinessFeedback(
  state: PlanningState,
  parent: string,
  run: PlanningRun,
  context: { plan: PlanBrief; validated: Plan; pass: PlanPass },
): Promise<{ feedback: string; findings: PlanningFinding[] }> {
  const { plan, validated, pass } = context
  let proof: string[]
  try {
    using _proofLimit = holdGateSlotLimit(run.config.gateSlots)
    proof = await verifyPlanningExecution(
      run.record.directory,
      validated,
      run.controller.signal,
      (progress) =>
        ignoreRejection(
          roleMilestone(
            state.api,
            parent,
            `Execution readiness for ${plan.slug}: ${progress.gate.name} (${progress.index}/${progress.total}).`,
            { stage: "preflight" },
          ),
        ),
    )
  } catch (error) {
    run.controller.signal.throwIfAborted()
    return { feedback: `Execution readiness failed: ${errorMessage(error)}`, findings: [] }
  }
  const findings = await review(state, parent, run, {
    plan,
    feedback: reviewFeedback(pass),
    evidence: proof.join("\n"),
  })
  let choice: string
  if (findings.length === 0) {
    choice = ""
  } else {
    choice = JSON.stringify(findings)
  }
  return { feedback: choice, findings }
}

async function requireDelegatedPackets(
  run: PlanningRun,
  plan: PlanBrief,
  reply: string,
): Promise<void> {
  const directory = `${planRecordDir(plan.slug)}/${TASK_PACKETS_DIRECTORY}`
  const delegated = [...run.packetFiles].some((path) => path.startsWith(`${directory}/`))
  let files: string[]
  if (delegated) {
    files = await unlessMissing(readdir(join(run.record.directory, directory)), [])
  } else {
    files = []
  }
  const packets = files.filter((file) => file.endsWith(".md"))
  if (packets.length === 0) {
    throw new Error(
      `planning author produced no task packets for ${plan.slug}: ${replyExcerpt(reply)}`,
    )
  }
  for (const file of packets) {
    const path = `${directory}/${file}`
    if (!run.packetFiles.has(path)) {
      throw new Error(`task packet has no delegated author: ${path}`)
    }
  }
}

export { authorPlan, recordUnresolved }
