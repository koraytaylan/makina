/**
 * One reviewed correction of the plan checkout by the host: one architect with the implementing
 * rules changes the checkout, the host refuses work that moved its branch or HEAD, changed
 * protected plan records or host configuration, or changed nothing, commits exactly the tree the architect left without
 * hooks, and a fresh read-only reviewer judges that commit's diff. Only an acceptance with no
 * finding keeps the commit; anything else returns the checkout to the state it started from, so
 * the plan branch never holds unreviewed work. The plan gate correction and the feedback round on
 * a delivered request are its two users: their packets, titles and notes differ, the judgement
 * does not. Each user saves the commit it started from before the correction (the
 * `planCorrection` record of a checkpoint, the `kept` commit of a feedback round), so a return this
 * run could not make, or did not live to make, is made by the next locked start.
 */
import {
  type CheckoutState,
  checkoutState,
  restoreCheckout,
  sameCheckout,
} from "./checkoutSnapshot.ts"
import { reviewCorrection } from "./correctionReview.ts"
import { errorMessage } from "./errorMessage.ts"
import { excerpt, MAX_ROLE_SUMMARY_CHARACTERS } from "./excerpt.ts"
import { MAX_SCOPE_SESSION_RESTARTS, runArchitectScope } from "./factoryArchitect.ts"
import { resolvedRoleModel } from "./factoryContext.ts"
import { compactFindings } from "./factoryFindings.ts"
import {
  isRecoverableRoleSession,
  roleSessionLossLabel,
  roleTurnOptions,
  settled,
} from "./factoryRoleSessions.ts"
import { implementingArchitectRules } from "./factoryRoles.ts"
import { IntegrationReviewStoppedError, runStopRequested } from "./factoryStop.ts"
import type { FactoryDeps } from "./factoryTypes.ts"
import { diffOmittingLockfiles } from "./gitMerge.ts"
import { revParse } from "./gitRepository.ts"
import { commitAll } from "./gitTree.ts"
import { hostConfigurationRule, hostConfigurationUncommitted } from "./hostConfigurationChanges.ts"
import { protectedPlanRecordsDirty } from "./integrationEdits.ts"
import { formatFinding } from "./promptsFindings.ts"
import { promptAndExtract } from "./promptTurn.ts"
import { roleMilestone } from "./sessionActivity.ts"
import { INTEGRATION_CARD, reportTaskStage, runCardAgentSink } from "./taskStages.ts"
import { UnrestoredCheckoutError } from "./unrestoredCheckoutError.ts"

/**
 * How one correction ended: kept on the plan branch at `head` with the architect's `report`, or
 * discarded with the reason.
 */
type CorrectionOutcome =
  | { corrected: true; head: string; report: string }
  | { corrected: false; reason: string }

/** What one user of the engine supplies: its words, its packets and its notes. */
interface CorrectionUse {
  /** The name at the start of each notice, such as "Final plan gates". */
  title: string
  /** The start of each log line, such as "plan gates". */
  logPrefix: string
  /** What the role sessions are titled after, such as "plan gate correction". */
  subject: string
  /** Which attempt this is, as the card note and the log name it, such as "correction 1/3". */
  attempt: string
  /** What the architect does, as the log line says it after the model. */
  logAction: string
  /** What the architect does, as the notice says it after the title. */
  notice: string
  /** The card note of the review. */
  reviewNote: string
  /** The tree a discarded correction returns the checkout to, as a log line names it. */
  startTree: string
  /** What a fresh architect starts with after a lost session. */
  restartWith: string
  commitMessage: string
  architectPacket: (rejection: string | undefined) => string
  reviewPacket: (diff: string) => string
}

/** The plan checkout one correction works in, the clean state it starts from, and its user. */
interface CorrectionScope {
  deps: FactoryDeps
  integrationWorktree: string
  before: CheckoutState
  use: CorrectionUse
}

/**
 * The clean state of the plan checkout a correction starts from, or why none may start: the
 * checkout must be clean on the plan branch, or a discard could not return it there.
 */
async function correctionStart(
  integrationWorktree: string,
  planBranch: string,
): Promise<CheckoutState | { refused: string }> {
  const before = await checkoutState(integrationWorktree)
  if (!(before.clean && before.branch === planBranch)) {
    return { refused: "the plan checkout is not clean on the plan branch" }
  }
  return before
}

/**
 * One correction: the architect's turn, the host's judgement of the checkout it left, the commit
 * of exactly that tree and the fresh review of its diff. Whatever does not end accepted is
 * discarded by returning the checkout to `scope.before`; a stop is rethrown after that restore,
 * and any other failure is the correction's reason. `rejection` is why the previous attempt was
 * discarded, for the architect to avoid.
 * @throws {UnrestoredCheckoutError} When a discarded correction, or what its read-only reviewer
 *   changed, cannot be removed from the checkout: no further correction starts on it.
 */
async function correctOnce(
  scope: CorrectionScope,
  rejection: string | undefined,
): Promise<CorrectionOutcome> {
  const { deps, integrationWorktree, before, use } = scope
  const model = resolvedRoleModel(deps.config, "architect")
  reportTaskStage(deps, INTEGRATION_CARD, "fix", { note: use.attempt, model })
  deps.log(`${use.logPrefix}: an architect on ${model} ${use.logAction} (${use.attempt})`)
  await roleMilestone(
    deps.api,
    deps.invokingSessionID,
    `${use.title}: ${use.notice} (${use.attempt}).`,
    { stage: "architect" },
  )
  const judged = await settled(judgedCorrection(scope, rejection))
  if ("value" in judged && judged.value.corrected) {
    return judged.value
  }
  const restored = await restoreCheckout(integrationWorktree, before, { allowDetached: false })
  const left = `the host could not return the plan checkout to ${use.startTree}, so it is left as found and nothing more is committed in it`
  if ("error" in judged) {
    if (!restored) {
      deps.log(`${use.logPrefix}: ${left}`)
    }
    throw judged.error
  }
  if (!(restored || judged.value.corrected)) {
    throw new UnrestoredCheckoutError(`${judged.value.reason}; ${left}`)
  }
  return judged.value
}

/** One correction as judged: a stop is thrown, and any other failure is the correction's reason. */
async function judgedCorrection(
  scope: CorrectionScope,
  rejection: string | undefined,
): Promise<CorrectionOutcome> {
  const { deps } = scope
  try {
    return await architectCorrection(scope, rejection)
  } catch (error) {
    deps.signal?.throwIfAborted()
    if (
      error instanceof IntegrationReviewStoppedError ||
      error instanceof UnrestoredCheckoutError ||
      (await runStopRequested(deps))
    ) {
      throw error
    }
    return { corrected: false, reason: `the correction did not complete: ${errorMessage(error)}` }
  }
}

/** The architect's turn and everything that judges it, up to the review's verdict. */
async function architectCorrection(
  scope: CorrectionScope,
  rejection: string | undefined,
): Promise<CorrectionOutcome> {
  const { deps, integrationWorktree, before, use } = scope
  const report = await runArchitectScope(deps, {
    signal: deps.signal,
    title: `Architect: ${use.subject} — ${deps.plan.slug}`,
    directory: integrationWorktree,
    permissions: implementingArchitectRules(),
    model: resolvedRoleModel(deps.config, "architect"),
    agent: {
      role: "architect",
      note: use.attempt,
      sink: runCardAgentSink(deps, INTEGRATION_CARD),
    },
    turn: (sessionId) =>
      promptAndExtract(
        deps.api,
        sessionId,
        use.architectPacket(rejection),
        roleTurnOptions(deps, deps.signal, "integration-fix"),
      ),
    onSuccess: (reply: string) => Promise.resolve(reply),
    restartable: isRecoverableRoleSession,
    beforeRestart: async () => {
      if (!(await restoreCheckout(integrationWorktree, before, { allowDetached: false }))) {
        throw new UnrestoredCheckoutError(
          `integration checkout ${integrationWorktree} could not be restored before restarting ${use.subject}`,
        )
      }
    },
    restartLog: (error, attempt) =>
      `${use.subject} architect session ${roleSessionLossLabel(error)} (${attempt + 1}/${MAX_SCOPE_SESSION_RESTARTS}); starting a fresh architect with ${use.restartWith}`,
  })
  // A stop seen after the architect's turn starts no reviewer and keeps nothing of the turn.
  if (await runStopRequested(deps)) {
    throw new IntegrationReviewStoppedError()
  }
  const refused = await refusedCorrection(scope, report)
  if (refused !== undefined) {
    return { corrected: false, reason: refused }
  }
  // Hook-free, so the committed tree is exactly the tree the architect left and the review judges.
  await commitAll(integrationWorktree, use.commitMessage)
  const head = await revParse(integrationWorktree, "HEAD")
  const diff = await diffOmittingLockfiles(integrationWorktree, before.head, head, {
    omittedPaths: [deps.plan.relPath],
  })
  const verdict = await reviewCorrection(scope, diff)
  if (verdict === null) {
    return { corrected: false, reason: "independent review of the correction delivered no verdict" }
  }
  if (verdict.verdict === "ACCEPT" && verdict.findings.length === 0) {
    deps.log(`${use.logPrefix}: independent review accepted the correction ${head}`)
    return { corrected: true, head, report }
  }
  return {
    corrected: false,
    reason: `independent review rejected the correction:\n${compactFindings(verdict.findings).map(formatFinding).join("\n")}`,
  }
}

/** Why the host refuses the checkout a correction architect left, or undefined when it may be reviewed. */
async function refusedCorrection(
  scope: CorrectionScope,
  report: string,
): Promise<string | undefined> {
  const { integrationWorktree, before } = scope
  const left = await checkoutState(integrationWorktree)
  if (left.head !== before.head || left.branch !== before.branch) {
    return "the architect moved the plan checkout's branch or HEAD, which only the host may do"
  }
  if (await protectedPlanRecordsDirty(integrationWorktree)) {
    return "the architect changed protected plan records; a correction may only change project files"
  }
  // The correction starts from a clean checkout, so every host configuration path left uncommitted is the architect's.
  const configuration = await hostConfigurationUncommitted(integrationWorktree)
  if (configuration.length > 0) {
    return `the architect changed host configuration: ${hostConfigurationRule(configuration)}; a correction may only change project files`
  }
  if (sameCheckout(before, left)) {
    return `the architect changed nothing: ${excerpt(report, MAX_ROLE_SUMMARY_CHARACTERS)}`
  }
  return undefined
}

export type { CorrectionOutcome, CorrectionUse }
export { correctionStart, correctOnce }
