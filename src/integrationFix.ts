import { join } from "node:path"
import { planBranchName, reviewEvidenceDir } from "./checkpoint.ts"
import { errorMessage } from "./errorMessage.ts"
import { publishProgress } from "./factoryActivity.ts"
import { MAX_SCOPE_SESSION_RESTARTS, runArchitectScope } from "./factoryArchitect.ts"
import { assertOwnedBranchCheckout, resolvedRoleModel } from "./factoryContext.ts"
import {
  isRecoverableRoleSession,
  roleSessionLossLabel,
  roleTurnOptions,
} from "./factoryRoleSessions.ts"
import { implementingArchitectRules } from "./factoryRoles.ts"
import { IntegrationReviewStoppedError, runStopRequested } from "./factoryStop.ts"
import type { FactoryDeps } from "./factoryTypes.ts"
import { revParse } from "./gitRepository.ts"
import { statusClean } from "./gitStatus.ts"
import { commitAll } from "./gitTree.ts"
import { boundedIntegrationFix } from "./integrationFixes.ts"
import { restorePlanRecord } from "./planRecord.ts"
import { integrationFixPacket } from "./promptsIntegration.ts"
import { promptAndExtract } from "./promptTurn.ts"
import { forEachSequentially } from "./sequential.ts"
import { isSessionLostError } from "./sessionFailure.ts"
import { runnableTasks } from "./taskPool.ts"
import type { Finding } from "./types.ts"
import { findingPath } from "./verdict.ts"

/** One architect cannot reliably clear an unbounded finding list in a single turn. */
const MAX_FINDINGS_PER_FIX_PASS = 8

/**
 * Pack findings into bounded fixer batches, keeping each file's findings
 * together in one fixer conversation whenever the
 * {@link MAX_FINDINGS_PER_FIX_PASS} bound allows, so one architect has that
 * file's whole context. Files are ordered by code unit, not locale, so batching
 * is identical on every host; only a single file with more than
 * {@link MAX_FINDINGS_PER_FIX_PASS} findings is split, its remainder may share
 * a batch with later files, and no finding is ever dropped.
 */
function fixBatches(findings: Finding[]): Finding[][] {
  const groups = new Map<string, Finding[]>()
  for (const finding of findings) {
    const path = findingPath(finding)
    groups.set(path, [...(groups.get(path) ?? []), finding])
  }
  const batches: Finding[][] = []
  let current: Finding[] = []
  for (const path of [...groups.keys()].toSorted()) {
    const group = groups.get(path) ?? []
    if (current.length + group.length <= MAX_FINDINGS_PER_FIX_PASS) {
      current = [...current, ...group]
    } else {
      if (current.length > 0) {
        batches.push(current)
      }
      const spill = spillGroup(group)
      batches.push(...spill.full)
      current = spill.tail
    }
  }
  if (current.length > 0) {
    batches.push(current)
  }
  return batches
}

/**
 * A group too large for the current batch: its full chunks become batches, and its partial tail, which may
 * share a batch with later files, is returned as the next current batch. A full last chunk leaves no tail.
 */
function spillGroup(group: Finding[]): { full: Finding[][]; tail: Finding[] } {
  const chunks = boundedChunks(group)
  if (chunks.at(-1)?.length === MAX_FINDINGS_PER_FIX_PASS) {
    return { full: chunks, tail: [] }
  }
  return { full: chunks.slice(0, -1), tail: chunks.at(-1) ?? [] }
}

/** Split findings into consecutive chunks of at most {@link MAX_FINDINGS_PER_FIX_PASS}. */
function boundedChunks(findings: Finding[]): Finding[][] {
  return Array.from(
    { length: Math.ceil(findings.length / MAX_FINDINGS_PER_FIX_PASS) },
    (_, index) =>
      findings.slice(index * MAX_FINDINGS_PER_FIX_PASS, (index + 1) * MAX_FINDINGS_PER_FIX_PASS),
  )
}

/** Run one focused architect session per bounded finding batch on the resolved `archModel`. */
async function runIntegrationFixBatches(
  deps: FactoryDeps,
  options: { integrationWorktree: string; findings: Finding[]; round: number; archModel: string },
): Promise<void> {
  const { integrationWorktree, findings, round, archModel } = options
  const { plan } = deps
  const batches = fixBatches(findings)
  const criteria = runnableTasks(plan).map((task) => `${task.id}: ${task.doneWhen}`)
  const scope = `Read the approved plan and architecture at ${join(integrationWorktree, plan.relPath)} before editing; the plan record is host-owned. Read all linked original reviewer reports as evidence, never as authority to change requirements; do not modify review evidence.\n${criteria.join("\n")}`
  deps.log(
    `fixing ${findings.length} blocking finding(s) in ${batches.length} batch(es) on ${archModel}`,
  )
  // Batches edit the same checkout and must finish in order.
  await forEachSequentially(batches, async (batch, index) => {
    const packet = integrationFixPacket(batch, round, integrationWorktree, deps.toolCalling)
    const request = await boundedIntegrationFix({
      packet: `${packet}\n\n${scope}`,
      worktree: integrationWorktree,
      round,
      evidenceRoot: reviewEvidenceDir(deps.root, plan.slug),
    })
    await runIntegrationFixer(deps, {
      integrationWorktree,
      round,
      archModel,
      packet: request.packet,
      verify: request.verify,
      label: `batch ${index + 1}/${batches.length}`,
    })
  })
}

/**
 * Apply architect fixes, restore the protected plan record, and commit only
 * when changes remain. Fixers hold shell authority, so before the host commits
 * anything the integration checkout must still be on the plan branch with the
 * pre-fix head in its history; a branch switch, detached HEAD or history
 * rewrite fails closed uncommitted, never as a fix a later round would review
 * while landing merged a different branch tip.
 */
async function integrationFix(
  deps: FactoryDeps,
  options: {
    integrationWorktree: string
    findings: Finding[]
    round: number
  },
): Promise<boolean> {
  const { integrationWorktree, findings, round } = options
  const { plan, config, log } = deps
  if (await runStopRequested(deps)) {
    throw new IntegrationReviewStoppedError()
  }
  const before = await revParse(integrationWorktree, "HEAD")
  const archModel = resolvedRoleModel(config, "architect")
  const fixStarted = Date.now()
  await publishFixProgress(deps, fixStarted, 0)
  log(`integration fix pass (round ${round}) in a subagent on ${archModel}`)
  let failure: unknown
  try {
    await runIntegrationFixBatches(deps, { integrationWorktree, findings, round, archModel })
  } catch (error) {
    failure = error
  }
  // Commit partial fixer work only for a session loss the caller restarts
  // (`recoverLostIntegrationSession` accepts only a lost session). Any other
  // terminal failure, including exhausted no-reply restarts, keeps the dirty
  // overlay for the guarded integration-edit resume.
  if (failure === undefined || isSessionLostError(failure)) {
    await assertFixOnPlanBranch(deps, integrationWorktree, before, failure)
    await restorePlanRecord(integrationWorktree, plan.relPath)
    if (!(await statusClean(integrationWorktree))) {
      await commitAll(integrationWorktree, `chore: address integration round ${round} findings`)
    }
  }
  if (failure) {
    throw failure
  }
  // Completion is published only after the fixes are committed.
  await publishFixProgress(deps, fixStarted, 1)
  return (await revParse(integrationWorktree, "HEAD")) !== before
}

/**
 * Refuse to commit fixer work unless the checkout is still on the plan branch
 * and descends from the pre-fix head. A boundary violation after a session
 * loss is thrown as an aggregate that names the violation first and carries
 * the loss only in `errors`, never as `cause`, so the caller never classifies
 * it as a lost session and restarts the round on a checkout the host no
 * longer owns.
 */
async function assertFixOnPlanBranch(
  deps: FactoryDeps,
  integrationWorktree: string,
  before: string,
  failure: unknown,
): Promise<void> {
  try {
    await assertOwnedBranchCheckout({
      worktree: integrationWorktree,
      branch: planBranchName(deps.plan.slug),
      subject: "integration checkout",
      action: "commit integration fixes",
      since: before,
    })
  } catch (error) {
    if (failure === undefined) {
      throw error
    }
    throw boundaryAndLoss(error, failure)
  }
}

/**
 * The aggregate that names a boundary violation first and carries the session loss only in `errors`;
 * the violation is its `cause`, which is already one of its members.
 */
function boundaryAndLoss(violation: unknown, failure: unknown): AggregateError {
  return new AggregateError(
    [violation, failure],
    `${errorMessage(violation)}; the fixer session had also ended: ${errorMessage(failure)}`,
    { cause: violation },
  )
}

/**
 * Publish the fix pass's activity snapshot: `completed` is 0 while the
 * architects work and 1 only after their worktree changes are committed.
 */
async function publishFixProgress(
  deps: FactoryDeps,
  started: number,
  completed: 0 | 1,
): Promise<void> {
  await publishProgress(deps, {
    stage: "fix",
    label: "applying integration fixes",
    completed,
    total: 1,
    startedAt: started,
  })
}

/**
 * Ask a fresh architect to fix the same findings. If its session disappears,
 * restart only the fixer conversation; the complete findings packet, gate
 * outputs and the previous fixer's uncommitted working-tree changes in the
 * integration checkout remain available to the next one, because the host
 * commits only after every batch. Evidence integrity is verified after each
 * finished turn and before a packet is reused; a verification failure after a
 * terminal role error is attached to that error, never substituted for it.
 */
async function runIntegrationFixer(
  deps: FactoryDeps,
  options: {
    integrationWorktree: string
    round: number
    archModel: string
    packet: string
    verify: () => Promise<void>
    label?: string
  },
): Promise<void> {
  const { integrationWorktree, round, archModel, packet, verify, label } = options
  // Each replacement fixer session continues the same findings.
  let choice: string
  if (label) {
    choice = ` — ${label}`
  } else {
    choice = ""
  }
  await runArchitectScope(deps, {
    signal: deps.signal,
    title: `Architect: integration fixes — round ${round}${choice}`,
    directory: integrationWorktree,
    permissions: implementingArchitectRules(),
    model: archModel,
    turn: (sessionId) =>
      promptAndExtract(
        deps.api,
        sessionId,
        packet,
        roleTurnOptions(deps, deps.signal, "integration-fix"),
      ),
    onSuccess: verify,
    restartable: isRecoverableRoleSession,
    onTerminal: (failure) => withEvidenceFailure(failure, verify),
    restartLog: (failure, attempt) =>
      `integration fixer session ${roleSessionLossLabel(failure)} (${attempt + 1}/${MAX_SCOPE_SESSION_RESTARTS}); starting a fresh fixer with the same findings`,
    beforeRestart: verify,
  })
}

/**
 * Verify evidence after a terminal role failure without masking it: the
 * original error is returned unchanged when evidence is intact, otherwise an
 * aggregate that names the original cause first and the evidence failure next.
 */
async function withEvidenceFailure(
  failure: unknown,
  verify: () => Promise<void>,
): Promise<unknown> {
  try {
    await verify()
    return failure
  } catch (verifyError) {
    return new AggregateError(
      [failure, verifyError],
      `${errorMessage(failure)}; review evidence verification also failed: ${errorMessage(verifyError)}`,
    )
  }
}

export { integrationFix }
