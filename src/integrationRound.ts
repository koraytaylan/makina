import { join } from "node:path"
import {
  type CheckoutState,
  checkoutSnapshot,
  checkoutState,
  restoreCheckout,
} from "./checkoutSnapshot.ts"
import { saveCheckpoint, slugDir } from "./checkpoint.ts"
import {
  blockingFindings,
  compactFindings,
  type FactoryDeps,
  finishAfterTurn,
  IntegrationReviewStoppedError,
  type IntegrationRound,
  type IntegrationRoundOptions,
  MAX_SCOPE_SESSION_RESTARTS,
  promptVerdictWithFormatRetry,
  publishProgress,
  repairFactoryPlanRecord,
  resolvedRoleModel,
  roleTurnOptions,
  runStopRequested,
  settled,
  spawnTrackedSession,
} from "./factoryContext.ts"
import { integrationGateReporter, integrationReviewReporter } from "./factoryReporters.ts"
import { type GateResult, gateBlocker, runGates } from "./gates.ts"
import {
  changedPathListing,
  currentBranch,
  diffNameOnly,
  diffOmittingLockfiles,
  gitOk,
  revParse,
  shortOid,
  statusClean,
} from "./git.ts"
import { integrationFix } from "./integrationFix.ts"
import {
  assertIntegrationPacket,
  type BoundedIntegrationReviewInput,
  boundedIntegrationReview,
  DIRECT_REVIEW_LABEL,
  type IntegrationDecision,
  type IntegrationReviewProgress,
  type IntegrationReviewRequest,
  integrationReceiptInstructions,
  parseIntegrationDecision,
} from "./integrationReview.ts"
import { isolatedCheckout, logCheckoutCleanup } from "./lifecycle.ts"
import { protectedRecordBlock } from "./planAmendment.ts"
import { integrationChecks } from "./planChecks.ts"
import { planAuthorizationPath } from "./planPaths.ts"
import { formatDuration } from "./progress.ts"
import {
  collectInstructionFiles,
  type InstructionFiles,
  integrationBriefPacket,
  integrationFinalReviewPacket,
  verdictRetryPacket,
} from "./prompts.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"
import { roleMilestone, SessionNoReplyError } from "./sessions.ts"
import { sha256Hex } from "./sha256.ts"
import type { Checkpoint, Finding, Gate, IntegrationProgress, Plan, Verdict } from "./types.ts"
import { readOnlyArchitectRules } from "./verification.ts"

/** Label of the fresh final delta-closure review that closes an incremental round. */
const FINAL_REVIEW_LABEL = "final delta-closure review"
/** Corrective guidance once the host has restored a checkout a gate sweep changed. */
const DISCARDED_BYPRODUCTS =
  "The host discarded these byproducts; make the gate write only ignored output (or stop it modifying the checkout) without weakening the gate."

interface IntegrationGateSweep {
  gates: Gate[]
  results: GateResult[]
  outcome?: IntegrationRound
}

/** Announce the gate count before the sweep and seed its activity snapshot. */
async function beginIntegrationGates(
  deps: FactoryDeps,
  round: number,
  gates: Gate[],
  started: number,
): Promise<void> {
  await publishProgress(deps, {
    stage: "gates",
    label: "integration gates",
    completed: 0,
    total: gates.length,
    startedAt: started,
  })
  await roleMilestone(
    deps.api,
    deps.invokingSessionID,
    `Integration round ${round}: running ${gates.length} approved gate${gates.length === 1 ? "" : "s"} before independent review; host gates run sequentially and review subagents start only after they pass.`,
    { stage: "gate", round },
  )
}

/** Run one round's gates while keeping the invoking chat informed of real progress. */
async function runIntegrationGateSweep(options: {
  deps: FactoryDeps
  checkpoint: Checkpoint
  integrationWorktree: string
  round: number
  failures: { previous?: string }
}): Promise<IntegrationGateSweep> {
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
    return { gates, results: gateResults, outcome: { kind: "blocked", detail: mutation.blocked } }
  }
  const results = mutation ? withGateMutation(gateResults, mutation.result) : gateResults
  const failedGate = gateResults.every((result) => result.passed)
    ? "checkout cleanliness"
    : (gates[gateResults.length - 1]?.name ?? "unknown gate")
  const outcome = await integrationGateRound({
    deps,
    integrationWorktree,
    round,
    gateResults: results,
    failures,
    announce: (kind) => announceGateStop(deps, { round, failedGate, started }, kind),
  })
  if (outcome) return { gates, results, outcome }
  await roleMilestone(
    deps.api,
    deps.invokingSessionID,
    `Integration gates passed: ${gates.length}/${gates.length} in ${formatDuration(Date.now() - started)}; starting independent review.`,
    { stage: "gate", round, passed: true },
  )
  return { gates, results }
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
  await roleMilestone(
    deps.api,
    deps.invokingSessionID,
    `Integration round ${round}: gates stopped at ${failedGate} after ${formatDuration(Date.now() - started)}; ${kind === "blocked" ? "reporting a terminal blocker" : "starting a fix pass"}.`,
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

/**
 * Gates may write only ignored output. When a sweep changed project files or
 * Git state, a formerly clean checkout is restored exactly, so the byproducts
 * can never be blamed on a reviewer or committed by a fix pass, and the
 * mutation becomes a failed gate result whose fingerprint (the changed paths)
 * makes a repeat after a corrective pass terminal. A mutation the host cannot
 * separate from pre-existing edits, or cannot undo, blocks immediately.
 */
async function gateCheckoutMutation(
  worktree: string,
  before: CheckoutState,
  gates: Gate[],
  results: GateResult[],
): Promise<GateMutation | undefined> {
  const head = await revParse(worktree, "HEAD")
  if (head === before.head && (await checkoutSnapshot(worktree)) === before.snapshot) return
  const moved =
    head === before.head ? "" : `; HEAD moved ${shortOid(before.head)} -> ${shortOid(head)}`
  return restoredGateMutation({
    worktree,
    gates,
    results,
    moved,
    restore: async () =>
      before.clean && (await restoreCheckout(worktree, before, { allowDetached: false })),
  })
}

/** A restored sweep mutation as a failed gate result, or the blocker when it could not be undone. */
type GateMutation = { result: GateResult } | { blocked: string }

/**
 * Name the paths a sweep changed, then undo them with `restore`. The changed
 * paths are listed before the restore runs, so the failed result and its
 * fingerprint describe what the gates actually wrote.
 */
async function restoredGateMutation(input: {
  worktree: string
  gates: Gate[]
  results: GateResult[]
  moved: string
  restore: () => Promise<boolean>
}): Promise<GateMutation> {
  const { worktree, gates, results, moved, restore } = input
  const paths = await changedPathListing(worktree)
  const ran = gates
    .slice(0, results.length)
    .map((gate) => `'${gate.name}'`)
    .join(", ")
  const detail = `integration gate(s) ${ran} changed project files or Git state; gates may write only ignored output${moved}\nChanged paths:\n${paths.join("\n") || "(none listed; index or HEAD changed)"}`
  if (!(await restore())) {
    return {
      blocked: `${detail}\nThe host could not restore the pre-gate checkout, so gate byproducts cannot be separated from product edits; refusing review and fix passes.`,
    }
  }
  return {
    result: {
      passed: false,
      output: `${detail}\n${DISCARDED_BYPRODUCTS}`,
      fingerprint: sha256Hex(`${moved}\0${paths.join("\0")}`),
    },
  }
}

/**
 * Finish a sweep whose gates edited the protected plan record. The record kept
 * its dedicated repair route; every other path the gates changed is still
 * judged and restored, so byproducts never stay dirty into the next round
 * where they could be neither restored nor attributed. A restore failure
 * blocks; otherwise the round is the record repair, carrying the restored
 * byproducts as a failed gate result so a repeat stays terminal.
 */
async function repairedGateRecord(input: {
  integrationWorktree: string
  round: number
  before: CheckoutState
  /** HEAD after the gates and before the record repair. */
  gateHead: string
  gates: Gate[]
  gateResults: GateResult[]
}): Promise<IntegrationGateSweep> {
  const { integrationWorktree, round, before, gateHead, gates, gateResults } = input
  const repaired = `round ${round}: repaired an unauthorized plan-record edit`
  const mutation = await gateByproductsAfterRepair(
    integrationWorktree,
    { ...before, gateHead },
    gates,
    gateResults,
  )
  if (!mutation) {
    return {
      gates,
      results: gateResults,
      outcome: { kind: "fix", changed: false, detail: repaired },
    }
  }
  if ("blocked" in mutation) {
    return { gates, results: gateResults, outcome: { kind: "blocked", detail: mutation.blocked } }
  }
  return {
    gates,
    results: withGateMutation(gateResults, mutation.result),
    outcome: {
      kind: "fix",
      changed: false,
      detail: `${repaired}; the host also restored the gates' other checkout changes:\n${mutation.result.output}`,
    },
  }
}

/**
 * Judge gate byproducts after a plan-record repair. Gates that moved HEAD are
 * judged against the exact pre-gate checkout, which also discards the repair
 * commit stacked on their commit: the record was already intact before the
 * gates ran. A repair that alone committed on the pre-gate branch leaves a
 * clean checkout at that host commit as the expected state, since the
 * pre-gate snapshot names the earlier HEAD; any remaining change is then a
 * byproduct, restored to that commit and verified clean.
 */
async function gateByproductsAfterRepair(
  worktree: string,
  before: CheckoutState & { gateHead: string },
  gates: Gate[],
  results: GateResult[],
): Promise<GateMutation | undefined> {
  const head = await revParse(worktree, "HEAD")
  if (before.gateHead !== before.head || head === before.head) {
    return gateCheckoutMutation(worktree, before, gates, results)
  }
  const branch = await currentBranch(worktree)
  if (branch === before.branch && (await statusClean(worktree))) return
  return restoredGateMutation({
    worktree,
    gates,
    results,
    moved: "",
    restore: async () =>
      before.clean &&
      branch === before.branch &&
      Boolean(branch) &&
      (await restoreCleanCommit(worktree, branch, head)),
  })
}

/**
 * Return a checkout to a clean `branch` at `head`, keeping ignored output.
 * @returns True only when a fresh read shows that branch and commit with a clean status.
 */
async function restoreCleanCommit(
  worktree: string,
  branch: string,
  head: string,
): Promise<boolean> {
  try {
    await gitOk(worktree, ["checkout", "--force", branch])
    await gitOk(worktree, ["reset", "--hard", head])
    // Without -x, ignored dependency and build output survives.
    await gitOk(worktree, ["clean", "-fd"])
    return (
      (await revParse(worktree, "HEAD")) === head &&
      (await currentBranch(worktree)) === branch &&
      (await statusClean(worktree))
    )
  } catch {
    return false
  }
}

/**
 * Fold a restored sweep mutation into the gate results exactly once. A gate
 * that changed the checkout already failed itself, so its result only gains
 * the restoration notice (its fingerprint is kept, so a repeat stays
 * terminal); the sweep-wide result is appended only for a change that no
 * executed gate was charged with, which still fails the sweep closed.
 */
function withGateMutation(results: GateResult[], mutation: GateResult): GateResult[] {
  const failed = results.at(-1)
  if (!failed || failed.passed) return [...results, mutation]
  return [
    ...results.slice(0, -1),
    { ...failed, output: `${failed.output}\n${DISCARDED_BYPRODUCTS}` },
  ]
}

/**
 * Run one integration round on the plan checkout: repair the plan record, sweep
 * the integration gates, then review, fix, amend or accept on the outcome.
 */
export async function integrationReviewRound(
  options: IntegrationRoundOptions,
): Promise<IntegrationRound> {
  const { deps, checkpoint, integrationWorktree, round, failures, progress } = options
  if (await runStopRequested(deps)) {
    return { kind: "stop", started: false }
  }
  await repairFactoryPlanRecord(deps, checkpoint, integrationWorktree)
  const sweep = await runIntegrationGateSweep({
    deps,
    checkpoint,
    integrationWorktree,
    round,
    failures,
  })
  if (sweep.outcome) return sweep.outcome
  const gatesOutput = sweep.results.map((result) => result.output).join("\n")
  const reviewed = await checkedIntegrationVerdict(options, gatesOutput)
  // Gates and the review already ran, so this round counts toward the budget.
  if (reviewed.kind === "stop") return { kind: "stop", started: true }
  if (reviewed.kind === "changed") return changedReviewCheckout(round)
  if (reviewed.kind === "blocked") return reviewed
  const verdict = reviewed.verdict
  if (verdict?.verdict === "ACCEPT") {
    deps.log(`integration round ${round}: ACCEPT`)
    return { kind: "accept" }
  }
  if (verdict === null) return retryIntegrationReview(deps, round)
  // A bare REJECT still blocks: a reviewer that supplies no actionable finding
  // cannot be treated as an accepted minor-only result.
  const findings = verdict.findings.length
    ? verdict.findings
    : [
        {
          title: "integration reviewer rejected the scope without actionable findings",
          severity: "blocker" as const,
        },
      ]
  const blocking = blockingFindings(findings)
  if (blocking.length === 0) return acceptMinorFindings(deps, round, findings)
  const protectedRecord = await protectedRecordBlock({
    deps,
    checkpoint,
    integrationWorktree,
    round,
    blocking,
    progress,
  })
  if (protectedRecord) return protectedRecord
  return await integrationFixPass(options, findings, blocking)
}

/**
 * Send a rejected review's blocking findings to one fix pass. The in-flight
 * action is persisted first so a thrown fix-pass failure still names this
 * round's review rather than an earlier settled round.
 */
async function integrationFixPass(
  options: IntegrationRoundOptions,
  findings: Finding[],
  blocking: Finding[],
): Promise<IntegrationRound> {
  const { deps, checkpoint, integrationWorktree, round, progress } = options
  const minor = findings.length - blocking.length
  deps.log(
    `integration round ${round}: REJECT with ${blocking.length} blocking finding(s) (${minor} minor recorded), running a fix pass`,
  )
  const rejected = `round ${round}: review rejected ${blocking.length} blocking finding(s) (${minor} minor recorded)`
  progress.lastDetail = `${rejected}; fix pass running`
  await saveCheckpoint(deps.root, checkpoint)
  const changed = await integrationFix(deps, { integrationWorktree, findings: blocking, round })
  return {
    kind: "fix",
    changed,
    findings: blocking.length,
    complete: true,
    detail: `${rejected}; fix pass ${changed ? "committed changes" : "made no product change"}`,
  }
}

/** A reviewer that mutated its checkout invalidates the snapshot without a code fix. */
function changedReviewCheckout(round: number): IntegrationRound {
  return {
    kind: "fix",
    changed: false,
    detail: `round ${round}: reviewer changed its checkout; a fresh review is required`,
  }
}

/** A review without a verdict is a delivery failure; retry the same head without a blind fix. */
function retryIntegrationReview(deps: FactoryDeps, round: number): IntegrationRound {
  deps.log(
    `integration round ${round}: review produced no valid verdict; retrying without a code change`,
  )
  return {
    kind: "retry",
    detail: `round ${round}: review produced no valid verdict; retrying the same head without a blind fix`,
  }
}

/**
 * Close the plan over minor observations; they are follow-ups, not blockers,
 * and travel with the acceptance so the host records them in the plan's
 * STATUS.md run entry and the landing commit.
 */
async function acceptMinorFindings(
  deps: FactoryDeps,
  round: number,
  findings: Finding[],
): Promise<IntegrationRound> {
  const count = findings.length
  const detail = `round ${round}: accepted with ${count} minor finding(s) recorded as follow-ups`
  deps.log(detail)
  await roleMilestone(
    deps.api,
    deps.invokingSessionID,
    `Integration review accepted with ${count} minor finding(s) recorded as follow-ups in the plan's STATUS.md and landing commit.`,
    { stage: "review", round, minorFindings: count },
  )
  return { kind: "accept", detail, followUps: compactFindings(findings) }
}

/** What follows a failed gate sweep: a terminal blocker or one fix pass. */
type GateStopKind = "blocked" | "fix"

type CheckedVerdict =
  | { kind: "stop" }
  | { kind: "changed" }
  | { kind: "blocked"; detail: string }
  | { kind: "verdict"; verdict: Verdict | null }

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
  return {
    kind: "fix",
    changed,
    detail: `round ${round}: gates failed; fix pass ${changed ? "committed changes" : "made no product change"}`,
  }
}

/** The committed integration head a review round pins, with its review range. */
interface PinnedReview {
  reviewedHead: string
  snapshot: string
  reviewBase: string
  incremental: boolean
  hasDelta: boolean
}

/**
 * Pin the clean integration head and its review range, or block. A dirty
 * checkout here is host or gate state, never a reviewer mutation, and must not
 * reach a reviewer or a fix commit. With no reviewed head the base itself is
 * under review, so a head equal to the run base has nothing reviewed to accept
 * and fails closed rather than starting from a synthetic acceptance.
 */
async function pinIntegrationReview(
  options: IntegrationRoundOptions,
): Promise<PinnedReview | { kind: "blocked"; detail: string }> {
  const { checkpoint, integrationWorktree, progress, round } = options
  if (!(await statusClean(integrationWorktree))) {
    return {
      kind: "blocked",
      detail: `round ${round}: the integration checkout was not clean after its gates passed, before any reviewer started; refusing to pin a review or commit uncommitted changes the host did not author`,
    }
  }
  const reviewedHead = await revParse(integrationWorktree, "HEAD")
  const snapshot = await checkoutSnapshot(integrationWorktree)
  const reviewBase = progress.reviewedHead ?? checkpoint.base
  const incremental = reviewBase !== checkpoint.base
  const hasDelta = reviewBase !== reviewedHead
  if (!(hasDelta || incremental)) {
    return {
      kind: "blocked",
      detail: `round ${round}: the integration head equals the run base; there is no reviewed implementation to accept`,
    }
  }
  return { reviewedHead, snapshot, reviewBase, incremental, hasDelta }
}

async function checkedIntegrationVerdict(
  options: IntegrationRoundOptions,
  gatesOutput: string,
): Promise<CheckedVerdict> {
  const { deps, checkpoint, progress } = options
  const pinned = await pinIntegrationReview(options)
  if ("kind" in pinned) return pinned
  const { reviewedHead, snapshot, reviewBase, incremental, hasDelta } = pinned
  // Only an incremental closure starts from this seed without a delta, and it
  // always proceeds to the fresh bounded delta-closure review below.
  let verdict: Verdict | null = { verdict: "ACCEPT", findings: [] }
  if (hasDelta) {
    const delta = await runDeltaReview(options, {
      reviewBase,
      reviewedHead,
      snapshot,
      gatesOutput,
      previousFindings: progress.openFindings ?? [],
    })
    if ("kind" in delta) return delta
    verdict = delta.verdict
  }
  const changed = await verifyReadOnlyReview(options, snapshot)
  if (changed) return changed
  if (verdict !== null) {
    progress.reviewedHead = reviewedHead
    // A skipped delta is an unchanged head: retain the open findings until
    // the final delta-closure review has actually verified them.
    if (hasDelta)
      progress.openFindings = verdict.verdict === "REJECT" ? compactFindings(verdict.findings) : []
    await saveCheckpoint(deps.root, checkpoint)
  }
  if (incremental && deltaClearsForFinalReview(verdict)) {
    return completeIncrementalReview({
      options,
      reviewedHead,
      snapshot,
      gatesOutput,
      progress,
    })
  }
  return { kind: "verdict", verdict }
}

/**
 * Whether an incremental delta verdict may proceed to the fresh bounded
 * delta-closure review: an ACCEPT, or a REJECT whose findings are all minor. A
 * delta covers only the fix-pass changes, so neither may close the plan by
 * itself; a bare REJECT without findings, or any blocking finding, still
 * blocks and goes to a fix pass instead.
 */
function deltaClearsForFinalReview(verdict: Verdict | null): verdict is Verdict {
  if (verdict === null) return false
  if (verdict.verdict === "ACCEPT") return true
  return verdict.findings.length > 0 && blockingFindings(verdict.findings).length === 0
}

/** Review only the delta since the last complete review; the initial round remains exhaustive. */
async function runDeltaReview(
  options: IntegrationRoundOptions,
  input: {
    reviewBase: string
    reviewedHead: string
    snapshot: string
    gatesOutput: string
    previousFindings: Finding[]
  },
): Promise<{ verdict: Verdict | null } | { kind: "stop" }> {
  const { deps, checkpoint, integrationWorktree, round } = options
  const { reviewBase, reviewedHead, snapshot, gatesOutput, previousFindings } = input
  const review = await integrationReviewPacket({
    ...options,
    worktree: integrationWorktree,
    gatesOutput,
    base: reviewBase,
    head: reviewedHead,
    previousFindings,
    scopeNote:
      reviewBase === checkpoint.base
        ? undefined
        : `Incremental delta review: prior independent reviews covered ${shortOid(checkpoint.base)}..${shortOid(reviewBase)}; this round reviews only ${shortOid(reviewBase)}..${shortOid(reviewedHead)} after a fix pass. Verify every open finding below and inspect actual source for interactions with the previously reviewed code.`,
  })
  const reviewStarted = Date.now()
  await publishProgress(deps, {
    stage: "review",
    label: "independent review",
    completed: 0,
    total: 1,
    startedAt: reviewStarted,
  })
  await roleMilestone(
    deps.api,
    deps.invokingSessionID,
    `Integration review round ${round}: starting an independent ${reviewBase === checkpoint.base ? "complete" : "incremental delta"} review of ${shortOid(reviewBase)}..${shortOid(reviewedHead)} (${Buffer.byteLength(review.packet)} packet bytes).`,
    { stage: "review", round },
  )
  try {
    const verdict = await boundedIntegrationReview(
      boundedReviewOptions(deps, {
        packet: review.packet,
        base: reviewBase,
        head: reviewedHead,
        worktree: integrationWorktree,
        progress: integrationReviewReporter(deps, round, reviewStarted),
      }),
      (request) => judgeIntegrationScope(options, snapshot, request),
    )
    return { verdict }
  } catch (error) {
    if (await runStopRequested(deps)) return { kind: "stop" }
    if (!(error instanceof IntegrationReviewChangedError)) throw error
    return { verdict: null }
  }
}

/**
 * Confirm no reviewer mutated the pinned integration checkout before recording
 * its verdict. A changed plan record is repaired first; any other change to the
 * pinned checkout goes to a blocker fix pass naming the `reviewer` role, while
 * an unchanged one returns `undefined` so the caller keeps its verdict.
 */
async function verifyReadOnlyReview(
  options: IntegrationRoundOptions,
  snapshot: string,
  reviewer = "integration reviewer",
): Promise<CheckedVerdict | undefined> {
  const { deps, checkpoint, integrationWorktree, round } = options
  if (await repairFactoryPlanRecord(deps, checkpoint, integrationWorktree)) {
    return { kind: "changed" }
  }
  if (await checkoutUnchanged(integrationWorktree, snapshot)) return undefined
  await integrationFix(deps, {
    integrationWorktree,
    round,
    findings: [
      {
        title: `Read-only ${reviewer} changed the checkout; rerun gates and independent review`,
        severity: "blocker",
      },
    ],
  })
  return { kind: "changed" }
}

/**
 * Close an incremental round with a fresh bounded delta-closure review. Its
 * instruction files are always collected over the whole plan range, so
 * collateral paths changed in earlier rounds keep their instructions even
 * though the last delta review never saw them.
 */
async function completeIncrementalReview(input: {
  options: IntegrationRoundOptions
  reviewedHead: string
  snapshot: string
  gatesOutput: string
  progress: IntegrationProgress
}): Promise<CheckedVerdict> {
  const { options, reviewedHead, snapshot, gatesOutput, progress } = input
  const { deps, checkpoint, integrationWorktree } = options
  try {
    const final = await finalIntegrationVerdict({
      options,
      reviewedHead,
      snapshot,
      gatesOutput,
      instructions: await collectReviewInstructions(
        integrationWorktree,
        deps.plan,
        checkpoint.base,
        reviewedHead,
      ),
    })
    if (final) {
      progress.openFindings = final.verdict === "REJECT" ? compactFindings(final.findings) : []
      await saveCheckpoint(deps.root, checkpoint)
    }
    return { kind: "verdict", verdict: final }
  } catch (error) {
    if (await runStopRequested(deps)) return { kind: "stop" }
    if (!(error instanceof IntegrationReviewChangedError)) throw error
    // As on the delta path, a dirty disposable per-batch checkout over an unchanged pinned
    // checkout is an unusable review, retried as a review recovery rather than a fix pass.
    return (
      (await verifyReadOnlyReview(options, snapshot, "final integration reviewer")) ?? {
        kind: "verdict",
        verdict: null,
      }
    )
  }
}

/** A read-only integration reviewer changed its isolated review checkout or the pinned checkout. */
class IntegrationReviewChangedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "IntegrationReviewChangedError"
  }
}

async function judgeIntegrationScope(
  options: IntegrationRoundOptions,
  snapshot: string,
  request: IntegrationReviewRequest,
): Promise<IntegrationDecision | null> {
  const { deps, integrationWorktree, round } = options
  if (await runStopRequested(deps)) throw new IntegrationReviewStoppedError()
  await assertIntegrationSnapshot(integrationWorktree, snapshot)
  const worktree = request.directory ?? integrationWorktree
  deps.log(
    `Integration review round ${round}${request.label ? `: ${request.label}` : ""}; ${Buffer.byteLength(request.packet)} UTF-8 packet bytes`,
  )
  let decision: IntegrationDecision | null
  try {
    decision = await integrationVerdict({
      deps,
      worktree,
      round,
      packet: request.packet,
      label: request.label,
      id: request.id,
      signal: scopeSignal(deps.signal, request.signal),
    })
    if (!(await statusClean(worktree)))
      throw new IntegrationReviewChangedError(
        "Integration reviewer changed its isolated review checkout",
      )
  } finally {
    await assertIntegrationSnapshot(integrationWorktree, snapshot)
  }
  if (await runStopRequested(deps)) throw new IntegrationReviewStoppedError()
  return decision
}

async function assertIntegrationSnapshot(worktree: string, snapshot: string): Promise<void> {
  if (!(await checkoutUnchanged(worktree, snapshot)))
    throw new IntegrationReviewChangedError("Integration reviewer changed the pinned checkout")
}

/**
 * Whether the pinned integration checkout is unchanged since review began.
 * Snapshot equality alone suffices: `pinIntegrationReview` takes the
 * snapshot right after `statusClean` passes, and the snapshot hashes HEAD's
 * rev-parse output, the branch, staged and unstaged diffs, porcelain status and
 * every untracked entry, so an equal snapshot means the same HEAD and a checkout
 * that is still clean.
 */
async function checkoutUnchanged(worktree: string, snapshot: string): Promise<boolean> {
  return (await checkoutSnapshot(worktree)) === snapshot
}

async function integrationReviewPacket(options: {
  deps: FactoryDeps
  checkpoint: Checkpoint
  worktree: string
  round: number
  gatesOutput: string
  base: string
  head: string
  previousFindings?: Finding[]
  scopeNote?: string
}): Promise<{ packet: string }> {
  const { deps, worktree, round, gatesOutput, base, head, previousFindings, scopeNote } = options
  const { plan, config, log } = deps
  const instructions = await collectReviewInstructions(worktree, plan, base, head)
  const model = resolvedRoleModel(config, "architect")
  log(
    `Factory ${plan.slug}: integration review round ${round} — a fresh read-only subagent on ${model} judges ${shortOid(base)}..${shortOid(head)}`,
  )
  const packet = integrationBriefPacket({
    plan,
    worktree,
    base,
    head,
    instructions,
    gatesOutput,
    diff: await diffOmittingLockfiles(worktree, base, head),
    previousFindings,
    scopeNote,
  })
  return { packet }
}

/** Instructions relevant to the complete reviewed plan plus every changed path. */
async function collectReviewInstructions(
  worktree: string,
  plan: Plan,
  base: string,
  head: string,
): Promise<InstructionFiles> {
  const changedPaths = await diffNameOnly(worktree, ["--no-renames", base, head])
  return collectInstructionFiles(worktree, [
    ...plan.tasks.flatMap((task) => task.touches),
    ...changedPaths,
  ])
}

/**
 * Close an incremental round with a fresh bounded delta-closure review. The reviewer gets
 * every acceptance criterion and the actual final checkout, not the full diff,
 * so unchanged files are not re-read through a redundant batch partition.
 */
async function finalIntegrationVerdict(input: {
  options: IntegrationRoundOptions
  reviewedHead: string
  snapshot: string
  gatesOutput: string
  instructions: InstructionFiles
}): Promise<IntegrationDecision | null> {
  const { options, reviewedHead, snapshot, gatesOutput, instructions } = input
  const { deps, checkpoint, integrationWorktree, round, progress } = options
  const packet = integrationFinalReviewPacket({
    plan: deps.plan,
    worktree: integrationWorktree,
    base: checkpoint.base,
    head: reviewedHead,
    instructions,
    gatesOutput,
    previousFindings: progress.openFindings,
  })
  const id = sha256Hex(packet)
  const started = Date.now()
  const reporter = integrationReviewReporter(deps, round, started)
  await publishProgress(deps, {
    stage: "review",
    label: FINAL_REVIEW_LABEL,
    completed: 0,
    total: 1,
    startedAt: started,
  })
  await roleMilestone(
    deps.api,
    deps.invokingSessionID,
    `Integration review round ${round}: delta review raised no blocking finding; starting the fresh final delta-closure review at ${shortOid(reviewedHead)}.`,
    { stage: "review", round },
  )
  const decision = await runFinalReviewDecision({
    options,
    packet,
    id,
    reviewedHead,
    snapshot,
    reporter,
  })
  await publishProgress(deps, {
    stage: "review",
    label: FINAL_REVIEW_LABEL,
    completed: 1,
    total: 1,
    startedAt: started,
  })
  return decision
}

/**
 * Options shared by every bounded review of one pinned integration head: the
 * plan's owner authorization record, the run's review evidence directory, the
 * run signal and log, the worker cap, and disposable checkouts at that head.
 */
function boundedReviewOptions(
  deps: FactoryDeps,
  scope: {
    packet: string
    base: string
    head: string
    worktree: string
    progress: (progress: IntegrationReviewProgress) => void
  },
): BoundedIntegrationReviewInput {
  return {
    ...scope,
    authorizationPath: planAuthorizationPath(scope.worktree, deps.plan.relPath),
    evidenceRoot: join(slugDir(deps.root, deps.plan.slug), "reviews"),
    signal: deps.signal,
    log: deps.log,
    concurrency: deps.config.concurrency,
    isolate: (work) =>
      isolatedCheckout(deps.root, scope.head, work, {
        onCleanupFailure: logCheckoutCleanup("integration review", deps.log),
        scope: "integration review",
      }),
  }
}

/**
 * Use one direct final review, acknowledging the packet's own receipt id, unless
 * the delta-closure packet framed by its receipt instructions needs bounded
 * partitioning. The direct review's progress is already published by the caller,
 * so only partitioned progress is reported, relabelled as this final review.
 */
function runFinalReviewDecision(input: {
  options: IntegrationRoundOptions
  packet: string
  id: string
  reviewedHead: string
  snapshot: string
  reporter: (progress: IntegrationReviewProgress) => void
}): Promise<IntegrationDecision | null> {
  const { options, packet, id, reviewedHead, snapshot, reporter } = input
  const { deps, checkpoint, integrationWorktree } = options
  return boundedIntegrationReview(
    {
      ...boundedReviewOptions(deps, {
        packet,
        base: checkpoint.base,
        head: reviewedHead,
        worktree: integrationWorktree,
        progress: (progress) => {
          if (progress.label !== DIRECT_REVIEW_LABEL)
            reporter({ ...progress, label: FINAL_REVIEW_LABEL })
        },
      }),
      receiptId: id,
      label: FINAL_REVIEW_LABEL,
    },
    (request) => judgeIntegrationScope(options, snapshot, request),
  )
}

/**
 * The signal that cancels one review scope's sessions: the run's own signal, the
 * scope's (aborted when a sibling scope of the same level fails), or both linked.
 */
function scopeSignal(run?: AbortSignal, scope?: AbortSignal): AbortSignal | undefined {
  return run && scope ? AbortSignal.any([run, scope]) : (run ?? scope)
}

/**
 * Obtain an independent integration decision with one format retry and configured-session cleanup.
 * An abort of `signal` interrupts the active review session through the host
 * cancellation API and starts no replacement session.
 */
function integrationVerdict(options: {
  deps: FactoryDeps
  worktree: string
  round: number
  packet: string
  label?: string
  id?: string
  signal?: AbortSignal
}): Promise<IntegrationDecision | null> {
  const { deps, worktree, round, packet } = options
  const { config, invokingSessionID } = deps
  const model = resolvedRoleModel(config, "architect")
  assertIntegrationPacket(packet)
  // Each replacement review session continues the same scope.
  return repeatSequentially(async (attempt) => {
    // A run stop observed before a (replacement) review session exists never
    // spawns one, even when the marker was persisted between monitor polls.
    options.signal?.throwIfAborted()
    if (await runStopRequested(deps)) throw new IntegrationReviewStoppedError()
    const sessionId = await spawnTrackedSession(deps, {
      parentID: invokingSessionID,
      title: `Architect: integration review — round ${round}${options.label ? ` — ${options.label}` : ""}`,
      directory: worktree,
      agent: "build",
      // Integration and final reviewers verify like architects but never edit, delegate or
      // start lifecycle runs: read-only scope is denied up front for every path.
      permissions: readOnlyArchitectRules(),
      model,
      verification: integrationChecks(deps.plan, config),
      unrestrictedVerification: true,
    })
    const verdict = await settled(integrationVerdictAttempt(deps, sessionId, options))
    // An unconfirmed finish fails the scope, still naming the review turn's own failure.
    await finishAfterTurn(deps, invokingSessionID, sessionId, verdict)
    if (!("error" in verdict)) return verdict.value
    const { error } = verdict
    if (!(error instanceof SessionNoReplyError) || attempt >= MAX_SCOPE_SESSION_RESTARTS)
      throw error
    deps.log(
      `Integration review round ${round}${options.label ? ` — ${options.label}` : ""}: no assistant reply; retrying the scope in a fresh review session (${attempt + 1}/${MAX_SCOPE_SESSION_RESTARTS})`,
    )
    return REPEAT
  })
}

/** One review conversation: full verdict, then the single bounded format correction. */
function integrationVerdictAttempt(
  deps: FactoryDeps,
  sessionId: string,
  options: { round: number; packet: string; label?: string; id?: string; signal?: AbortSignal },
): Promise<IntegrationDecision | null> {
  return promptVerdictWithFormatRetry(deps.api, sessionId, {
    packet: options.packet,
    retryPacket: `${verdictRetryPacket()}${options.id ? `\n${integrationReceiptInstructions(options.id)}` : ""}`,
    options: roleTurnOptions(deps, options.signal),
    parse: (text) => parseIntegrationDecision(text, options.id),
    announce: (decision) => announceIntegrationVerdict(deps, sessionId, options, decision),
  })
}

/** Post one parsed integration verdict to the invoking chat, whichever reply produced it. */
async function announceIntegrationVerdict(
  deps: FactoryDeps,
  sessionId: string,
  options: { round: number; label?: string },
  decision: IntegrationDecision,
): Promise<IntegrationDecision> {
  await roleMilestone(
    deps.api,
    deps.invokingSessionID,
    `Integration round ${options.round}${options.label ? ` — ${options.label}` : ""}: ${decision.verdict} (${decision.findings.length} findings).`,
    { childSessionID: sessionId, role: "architect", verdict: decision.verdict },
  )
  return decision
}
