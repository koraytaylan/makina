import { checkoutState } from "./checkoutSnapshot.ts"
import { publishProgress } from "./factoryActivity.ts"
import { repairFactoryPlanRecord } from "./factoryContext.ts"
import { integrationGateReporter } from "./factoryReporters.ts"
import type { FactoryDeps, IntegrationRound, IntegrationRoundOptions } from "./factoryTypes.ts"
import { type GateResult, gateBlocker } from "./gateResult.ts"
import { runGates } from "./gates.ts"
import { revParse } from "./gitRepository.ts"
import { integrationFix } from "./integrationFix.ts"
import {
  gateCheckoutMutation,
  repairedGateRecord,
  withGateMutation,
} from "./integrationGateRecord.ts"
import type { IntegrationReviewVerdict } from "./integrationReviewTypes.ts"
import { integrationChecks } from "./planChecks.ts"
import { formatDuration } from "./progress.ts"
import { roleMilestone } from "./sessionActivity.ts"
import { INTEGRATION_CARD, reportTaskStage } from "./taskStages.ts"
import type { Gate } from "./types.ts"

/** Announce the gate count before the sweep and seed its activity snapshot. */
async function beginIntegrationGates(
  deps: FactoryDeps,
  round: number,
  gates: Gate[],
  started: number,
): Promise<void> {
  reportTaskStage(deps, INTEGRATION_CARD, "gates", { note: `round ${round}` })
  await publishProgress(deps, {
    stage: "gates",
    label: "integration gates",
    completed: 0,
    total: gates.length,
    startedAt: started,
  })
  let choice: "" | "s"
  if (gates.length === 1) {
    choice = ""
  } else {
    choice = "s"
  }
  await roleMilestone(
    deps.api,
    deps.invokingSessionID,
    `Integration round ${round}: running ${gates.length} approved gate${choice} before independent review; host gates run sequentially and review subagents start only after they pass.`,
    { stage: "gate", round },
  )
}

/**
 * Run one round's gates while keeping the invoking chat informed of real progress.
 * @returns The round's outcome when the sweep ends it, otherwise the passing gate results.
 */
async function runIntegrationGateSweep(
  options: Omit<IntegrationRoundOptions, "progress">,
): Promise<IntegrationRound | GateResult[]> {
  const { deps, checkpoint, integrationWorktree, round, failures } = options
  const gates = integrationChecks(deps.plan, deps.config)
  const started = Date.now()
  await beginIntegrationGates(deps, round, gates, started)
  const before = await checkoutState(integrationWorktree)
  const gateResults = await sweepGates(deps, integrationWorktree, gates, { round, started })
  await publishProgress(deps, {
    stage: "gates",
    label: "integration gates",
    completed: gateResults.filter((result) => result.passed).length,
    total: gates.length,
    startedAt: started,
  })
  // Protected plan-record edits keep their dedicated repair route; any other
  // checkout change a gate made is judged next, after the repair too.
  const gateHead = await revParse(integrationWorktree, "HEAD")
  if (await repairFactoryPlanRecord(deps, checkpoint, integrationWorktree)) {
    return repairedGateRecord({ integrationWorktree, round, before, gateHead, gates, gateResults })
  }
  const mutation = await gateCheckoutMutation(integrationWorktree, before, gates, gateResults)
  if (mutation && "blocked" in mutation) {
    return { kind: "blocked", detail: mutation.blocked }
  }
  let choice2: GateResult[]
  if (mutation) {
    choice2 = withGateMutation(gateResults, mutation.result)
  } else {
    choice2 = gateResults
  }
  const results = choice2
  let failedGate: string
  if (gateResults.every((result) => result.passed)) {
    failedGate = "checkout cleanliness"
  } else {
    failedGate = gates[gateResults.length - 1]?.name ?? "unknown gate"
  }
  const outcome = await integrationGateRound({
    deps,
    integrationWorktree,
    round,
    gateResults: results,
    failures,
    announce: (kind) => announceGateStop(deps, { round, failedGate, started }, kind),
  })
  if (outcome) {
    return outcome
  }
  await roleMilestone(
    deps.api,
    deps.invokingSessionID,
    `Integration gates passed: ${gates.length}/${gates.length} in ${formatDuration(Date.now() - started)}; starting independent review.`,
    { stage: "gate", round, passed: true },
  )
  return results
}

/**
 * Tell the invoking chat where a round's gate sweep stopped and what follows,
 * before the follow-up runs, so the reported duration covers only the sweep.
 */
async function announceGateStop(
  deps: FactoryDeps,
  sweep: { round: number; failedGate: string; started: number },
  kind: GateStopKind,
): Promise<void> {
  const { round, failedGate, started } = sweep
  reportTaskStage(deps, INTEGRATION_CARD, "fix", { note: `round ${round}: ${failedGate} failed` })
  await roleMilestone(
    deps.api,
    deps.invokingSessionID,
    `Integration round ${round}: gates stopped at ${failedGate} after ${formatDuration(Date.now() - started)}; ${(kind === "blocked" && "reporting a terminal blocker") || "starting a fix pass"}.`,
    { stage: "gate", round, gate: failedGate, passed: false },
  )
}

/**
 * Run one round's ordered integration gates with progress reporting, failing
 * the first gate that changes project files or Git state so the report names it.
 */
function sweepGates(
  deps: FactoryDeps,
  worktree: string,
  gates: Gate[],
  progress: { round: number; started: number },
): Promise<GateResult[]> {
  return runGates(gates, worktree, deps.log, {
    signal: deps.signal,
    onProgress: integrationGateReporter(deps, progress.round, progress.started),
    rejectCheckoutChanges: true,
  })
}

/** What follows a failed gate sweep: a terminal blocker or one fix pass. */
type GateStopKind = "blocked" | "fix"

type CheckedVerdict =
  | { kind: "stop"; concurrent: string }
  | { kind: "changed" }
  | { kind: "blocked"; detail: string }
  | { kind: "verdict"; verdict: IntegrationReviewVerdict | null }

/**
 * Judge the gate group and run one gate fix pass; undefined means gates passed
 * cleanly. `announce` reports the stop before a blocker returns or the fix
 * pass starts, so the chat never hears of a fix pass after it finished.
 */
async function integrationGateRound(options: {
  deps: FactoryDeps
  integrationWorktree: string
  round: number
  gateResults: GateResult[]
  failures: { previous?: string }
  announce: (kind: GateStopKind) => Promise<void>
}): Promise<IntegrationRound | undefined> {
  const { deps, integrationWorktree, round, gateResults, failures, announce } = options
  if (!gateResults.some((result) => !result.passed)) {
    failures.previous = undefined
    return undefined
  }
  const blocker = gateBlocker(gateResults, failures.previous)
  failures.previous = gateResults.find((result) => !result.passed)?.fingerprint
  if (blocker) {
    await announce("blocked")
    return { kind: "blocked", detail: blocker }
  }
  await announce("fix")
  deps.log(`integration round ${round}: gates failed on the plan branch, running a fix pass`)
  const changed = await integrationFix(deps, {
    integrationWorktree,
    findings: [
      {
        title: "gates failed on the plan branch",
        severity: "blocker",
        note: gateResults.map((result) => result.output).join("\n"),
      },
    ],
    round,
  })
  let choice5: "committed changes" | "made no product change"
  if (changed) {
    choice5 = "committed changes"
  } else {
    choice5 = "made no product change"
  }
  return {
    kind: "fix",
    changed,
    detail: `round ${round}: gates failed; fix pass ${choice5}`,
  }
}

export { type CheckedVerdict, runIntegrationGateSweep }
