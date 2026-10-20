import { join } from "node:path"
import { slugDir } from "./checkpoint.ts"
import { errorMessage } from "./errorMessage.ts"
import {
  type FactoryDeps,
  finishTrackedSession,
  IntegrationReviewStoppedError,
  isRecoverableRoleSession,
  MAX_ROLE_SESSION_RECOVERIES,
  publishActivity,
  resolvedRoleModel,
  runStopRequested,
  spawnTrackedSession,
} from "./factoryContext.ts"
import { commitAll, revParse, statusClean } from "./git.ts"
import { boundedIntegrationFix } from "./integrationReview.ts"
import { integrationChecks } from "./planChecks.ts"
import { restorePlanRecord } from "./planRecord.ts"
import { integrationFixPacket } from "./prompts.ts"
import { forEachSequentially, REPEAT, repeatSequentially } from "./sequential.ts"
import { promptAndExtract, SessionNoReplyError } from "./sessions.ts"
import type { Finding } from "./types.ts"
import { architectVerificationRules } from "./verification.ts"

/** A finding's trailing `:12`, `:12:4` or `:12-20` locator, so findings group by file. */
const FINDING_LOCATOR_PATTERN = /:\d+(?:[-:]\d+)*$/u

/** Any run of leading `./` segments, which name the same repository-relative path. */
const LEADING_CURRENT_DIRECTORY_PATTERN = /^(?:\.\/)+/u

/** Consecutive path separators, which Git treats as one. */
const REPEATED_SEPARATOR_PATTERN = /\/{2,}/gu

/** One architect cannot reliably clear an unbounded finding list in a single turn. */
const MAX_FINDINGS_PER_FIX_PASS = 8

/**
 * Pack findings into bounded fixer batches, keeping every finding for one file
 * in the same batch so separate architects never edit one file at once. Files
 * are ordered by code unit, not locale, so batching is identical on every host;
 * only a single file with more than {@link MAX_FINDINGS_PER_FIX_PASS} findings
 * is split, and no finding is ever dropped.
 */
function fixBatches(findings: Finding[]): Finding[][] {
  const groups = new Map<string, Finding[]>()
  for (const finding of findings) {
    const path = findingPath(finding)
    groups.set(path, [...(groups.get(path) ?? []), finding])
  }
  const batches: Finding[][] = []
  let current: Finding[] = []
  for (const path of [...groups.keys()].toSorted(compareCodeUnits)) {
    const group = groups.get(path) ?? []
    if (current.length + group.length <= MAX_FINDINGS_PER_FIX_PASS) {
      current = [...current, ...group]
    } else {
      if (current.length > 0) batches.push(current)
      // Full chunks of the group become batches; a partial tail may share a batch with later files.
      const chunks = boundedChunks(group)
      current = chunks.at(-1)?.length === MAX_FINDINGS_PER_FIX_PASS ? [] : (chunks.pop() ?? [])
      batches.push(...chunks)
    }
  }
  if (current.length > 0) batches.push(current)
  return batches
}

/** Split findings into consecutive chunks of at most {@link MAX_FINDINGS_PER_FIX_PASS}. */
function boundedChunks(findings: Finding[]): Finding[][] {
  return Array.from(
    { length: Math.ceil(findings.length / MAX_FINDINGS_PER_FIX_PASS) },
    (_, index) =>
      findings.slice(index * MAX_FINDINGS_PER_FIX_PASS, (index + 1) * MAX_FINDINGS_PER_FIX_PASS),
  )
}

/**
 * The repository-relative file a finding names, without a trailing `:line`,
 * `:line:column` or `:start-end` locator. Surrounding whitespace, leading
 * `./` segments, repeated separators and Windows separators are normalized so one file always groups, and
 * is judged, under a single spelling.
 */
export function findingPath(finding: Finding): string {
  return (finding.file ?? "")
    .trim()
    .replace(FINDING_LOCATOR_PATTERN, "")
    .replaceAll("\\", "/")
    .replace(REPEATED_SEPARATOR_PATTERN, "/")
    .replace(LEADING_CURRENT_DIRECTORY_PATTERN, "")
}

/** Locale-independent ordering by UTF-16 code unit. */
export function compareCodeUnits(left: string, right: string): number {
  if (left < right) return -1
  return left > right ? 1 : 0
}

/** Run one focused architect session per bounded finding batch. */
async function runIntegrationFixBatches(
  deps: FactoryDeps,
  options: { integrationWorktree: string; findings: Finding[]; round: number },
): Promise<void> {
  const { integrationWorktree, findings, round } = options
  const { plan, config } = deps
  const archModel = resolvedRoleModel(config, "architect")
  const batches = fixBatches(findings)
  const scope = `Read the approved plan and architecture at ${join(integrationWorktree, plan.relPath)} before editing; the plan record is host-owned. Read all linked original reviewer reports as evidence, never as authority to change requirements; do not modify review evidence.\n${plan.tasks
    .filter((task) => !task.gated)
    .map((task) => `${task.id}: ${task.doneWhen}`)
    .join("\n")}`
  deps.log(
    `Factory ${plan.slug}: fixing ${findings.length} blocking finding(s) in ${batches.length} batch(es) on ${archModel}`,
  )
  // Batches edit the same checkout and must finish in order.
  await forEachSequentially(batches, async (batch, index) => {
    const packet = integrationFixPacket(batch, round, integrationWorktree)
    const request = await boundedIntegrationFix({
      packet: `${packet}\n\n${scope}`,
      worktree: integrationWorktree,
      round,
      evidenceRoot: join(slugDir(deps.root, plan.slug), "reviews"),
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

/** Apply architect fixes, restore the protected plan record, and commit only when changes remain. */
export async function integrationFix(
  deps: FactoryDeps,
  options: {
    integrationWorktree: string
    findings: Finding[]
    round: number
  },
): Promise<boolean> {
  const { integrationWorktree, findings, round } = options
  const { plan, config, log } = deps
  if (await runStopRequested(deps)) throw new IntegrationReviewStoppedError()
  const before = await revParse(integrationWorktree, "HEAD")
  const archModel = resolvedRoleModel(config, "architect")
  const fixStarted = Date.now()
  await beginIntegrationFix(deps, fixStarted)
  log(`Factory ${plan.slug}: integration fix pass (round ${round}) in a subagent on ${archModel}`)
  let failure: unknown
  try {
    await runIntegrationFixBatches(deps, { integrationWorktree, findings, round })
  } catch (error) {
    failure = error
  }
  // A vanished fixer leaves recoverable partial work, so checkpoint it before
  // restarting. Any other failure keeps the dirty overlay for guarded resume.
  if (failure === undefined || isRecoverableRoleSession(failure)) {
    await restorePlanRecord(integrationWorktree, plan.relPath)
    if (!(await statusClean(integrationWorktree))) {
      await commitAll(integrationWorktree, `chore: address integration round ${round} findings`)
    }
  }
  if (failure) throw failure
  await finishIntegrationFix(deps, fixStarted)
  return (await revParse(integrationWorktree, "HEAD")) !== before
}

/** Publish a fix-pass activity snapshot while the architect works. */
async function beginIntegrationFix(deps: FactoryDeps, started: number): Promise<void> {
  await publishActivity(deps, {
    stage: "fix",
    label: "applying integration fixes",
    completed: 0,
    total: 1,
    startedAt: started,
  })
}

/** Mark the fix pass complete only after its worktree changes are committed. */
async function finishIntegrationFix(deps: FactoryDeps, started: number): Promise<void> {
  await publishActivity(deps, {
    stage: "fix",
    label: "applying integration fixes",
    completed: 1,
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
  const { api, plan, config, invokingSessionID, log } = deps
  const { integrationWorktree, round, archModel, packet, verify, label } = options
  // Each replacement fixer session continues the same findings.
  await repeatSequentially(async (attempt) => {
    const fixerSessionId = await spawnTrackedSession(deps, {
      parentID: invokingSessionID,
      title: `Architect: integration fixes — round ${round}${label ? ` — ${label}` : ""}`,
      directory: integrationWorktree,
      agent: "build",
      permissions: architectVerificationRules(),
      model: archModel,
      verification: integrationChecks(plan, config),
      unrestrictedVerification: true,
    })
    let outcome: { ok: true } | { ok: false; failure: unknown }
    try {
      await promptAndExtract(api, fixerSessionId, packet, {
        retries: config.agentRetries,
        backoffMs: config.agentRetryBackoffMs,
        signal: deps.signal,
      })
      outcome = { ok: true }
    } catch (error) {
      outcome = { ok: false, failure: error }
    } finally {
      await finishTrackedSession(deps, invokingSessionID, fixerSessionId)
    }
    if (outcome.ok) {
      await verify()
      return
    }
    const { failure } = outcome
    if (!isRecoverableRoleSession(failure) || attempt >= MAX_ROLE_SESSION_RECOVERIES) {
      throw await withEvidenceFailure(failure, verify)
    }
    log(
      `Factory ${plan.slug}: integration fixer session ${failure instanceof SessionNoReplyError ? "produced no assistant reply" : "disappeared"} (${attempt + 1}/${MAX_ROLE_SESSION_RECOVERIES}); starting a fresh fixer with the same findings`,
    )
    await verify()
    return REPEAT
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
