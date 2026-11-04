import { createHash, type Hash } from "node:crypto"
import { realpath } from "node:fs/promises"
import { isDeepStrictEqual } from "node:util"
import { frameRepository } from "./checkoutSnapshot.ts"
import { CHECKPOINT_FILE, factoryDir, factoryStateSlugs, loadCheckpoint } from "./checkpoint.ts"
import { compareCodeUnits } from "./compare.ts"
import { parseDeveloperReport } from "./developerReport.ts"
import { settleAll } from "./dispose.ts"
import {
  markDraftReviewed,
  TRAILING_REFERENCE_PUNCTUATION,
  verifyDraftRepair,
} from "./draftRepair.ts"
import { errorMessage } from "./errorMessage.ts"
import { PARENT_ID_KEY } from "./externalKeys.ts"
import {
  finishAfterTurn,
  finishTrackedSession,
  settled,
  spawnTrackedSession,
  type TrackedSessionDeps,
} from "./factoryRoleSessions.ts"
import { implementingArchitectRules } from "./factoryRoles.ts"
import { verifyRepairFeasibility } from "./feasibility.ts"
import type { ReadinessModelLookup } from "./feasibilityModels.ts"
import { gitOk } from "./git.ts"
import { FACTORY_STATE_PATH, LOCAL_FACTORY_SETTINGS } from "./gitStatus.ts"
import {
  listWorktrees,
  parseWorktreeListing,
  parseWorktreeRecord,
  WORKTREE_RECORD_SEPARATOR,
} from "./gitWorktree.ts"
import { HostSnapshotError } from "./hostSnapshotError.ts"
import { parseJsonText } from "./jsonSpans.ts"
import { numericSlugWordPattern, planDirectoryPattern } from "./patterns.ts"
import { MAKINA_PERMISSIONS } from "./permissions.ts"
import { existingPlans, parsePlanNumber } from "./planNumbers.ts"
import type { PlanningRecord } from "./planningTypes.ts"
import { PLAN_RECORDS_ROOT, planRecordDir, relativeInside } from "./planPaths.ts"
import { promptAndExtract } from "./promptTurn.ts"
import { isOptionalString, isPlainRecord } from "./record.ts"
import { recoverRepairedRun } from "./recover.ts"
import { verifyFactoryRunRecovery } from "./recoverVerify.ts"
import { resolvePlanDir } from "./resolvePlanDir.ts"
import { CHECKOUT_ONLY_RULE } from "./roleCheckoutOnly.ts"
import { forEachSequentially } from "./sequential.ts"
import { taskRoleApi } from "./sessionActivity.ts"
import type { PromptOptions, SessionApi } from "./sessions.ts"
import { sharedControlDigest } from "./sharedGitState.ts"
import { frameRecord, snapshotEntry } from "./snapshotEntries.ts"
import { structuredReply } from "./structuredReply.ts"
import type { TaskDriver, TaskProgress } from "./taskOrchestrator.ts"
import type { FactoryConfig, PermissionRule, Verdict } from "./types.ts"
import { parseVerdict } from "./verdict.ts"
import { READ_ONLY_ARCHITECT_DENIED_ACTIONS, readOnlyArchitectRules } from "./verification.ts"

type RepairRole = "orchestrator" | "reviewer" | "architect"

/**
 * Roles with their own pinned model: the orchestrator, and the architect that
 * runs both repair passes and independent review passes. The factory's
 * developer and reviewer overrides never apply to repair workers.
 */
type RepairModelRole = "orchestrator" | "architect"

/** One repair scope and its pinned roles; workers never own acceptance or factory lifecycle state. */
interface RepairDriverOptions {
  api: SessionApi
  root: string
  parentId: string
  brief: string
  config: FactoryConfig
  models: Record<RepairModelRole, string>
  turns: PromptOptions
  modelExists?: ReadinessModelLookup
  /**
   * Plans the host itself must verify after an independent ACCEPT, whatever
   * targets the reviewer names. Callers must supply the host-derived scope fixed
   * at admission (see {@link repairRequiredTargets}), so the driver never falls
   * back to reviewer-chosen or silently re-derived scope.
   */
  requiredTargets: readonly string[]
  /**
   * The unapproved planning batch this repair fixes (see {@link draftRepairScope}):
   * workers run in its planning checkout, and an ACCEPT marks that commit reviewed.
   */
  draft?: PlanningRecord
  /** Records each worker this driver spawns, so a stop interrupts it immediately; absent records nothing. */
  tracking?: Omit<TrackedSessionDeps, "api">
}

/** Take a host repair snapshot, attributing any failure to the host rather than a role. */
async function hostRepairSnapshot(root: string): Promise<string> {
  try {
    return await repairSnapshot(root)
  } catch (error) {
    throw new HostSnapshotError(errorMessage(error), { cause: error })
  }
}

/** Host-enforced architect repair/review loop, with bounded passes and independent acceptance. */
class RepairDriver implements TaskDriver {
  readonly initial: TaskProgress = {
    stage: "architect",
    done: false,
    evidence:
      "Repair the targeted plans, then obtain independent review of the original refusal and required proofs.",
  }
  private readonly options: RepairDriverOptions
  private readonly api: SessionApi
  private readonly children = new Set<string>()
  private stage: TaskProgress["stage"] = "architect"
  private architectPasses = 0
  private reviewPasses = 0
  private readonly history: string[] = []
  private report?: string
  private revision = ""
  private terminal?: TaskProgress
  private readonly required: readonly string[]

  constructor(options: RepairDriverOptions) {
    this.options = options
    this.required = [...new Set(options.requiredTargets)]
    this.api = taskRoleApi(options.api, options.parentId)
  }

  /** The checkout workers repair and snapshots: the draft's planning checkout, else the invoking root. */
  private get checkout(): string {
    return this.options.draft?.directory ?? this.options.root
  }

  /** Only the bound orchestrator advances workers; success requires a fresh, unchanged review snapshot. */
  async advance(instructions: string, signal: AbortSignal): Promise<TaskProgress> {
    if (this.terminal) {
      return this.terminal
    }
    signal.throwIfAborted()
    try {
      if (this.stage === "review") {
        return await this.review(instructions, this.required, signal)
      }
      return await this.repair(instructions, signal)
    } catch (error) {
      signal.throwIfAborted()
      if (this.children.size > 0) {
        return this.fail(`Role cleanup could not be confirmed: ${errorMessage(error)}`)
      }
      if (error instanceof HostSnapshotError) {
        return this.reject(`Host repair snapshot failed: ${error.message}`)
      }
      return this.reject(`Role execution failed: ${errorMessage(error)}`)
    }
  }

  /** Redirect a deadlocked repair to a fresh architect pass, never bypassing independent review. */
  escalate(instructions: string, signal: AbortSignal): Promise<TaskProgress> {
    signal.throwIfAborted()
    if (this.terminal) {
      return Promise.resolve(this.terminal)
    }
    this.stage = "architect"
    this.history.push(
      `Orchestrator escalation: ${instructions || "Repair is deadlocked; diagnose and take over directly."}`,
    )
    return Promise.resolve(this.progress(this.history.join("\n\n")))
  }

  private async repair(instructions: string, signal: AbortSignal): Promise<TaskProgress> {
    if (this.architectPasses >= this.options.config.integrationReviewIterations) {
      return this.fail("Architect repair/review budget exhausted")
    }
    this.architectPasses += 1
    this.report = await this.worker("architect", instructions, signal)
    const report = parseDeveloperReport(this.report)
    if (!report) {
      return this.fail(
        `${INVALID_REPAIR_REPORT} The single format correction did not produce a valid report.\n${this.report}`,
      )
    }
    if (report.status !== "COMPLETE") {
      return this.reject(`Repair attempt did not complete:\n${this.report}`)
    }
    let recovered: string[]
    try {
      recovered = await this.recoverBaselines()
    } catch (error) {
      signal.throwIfAborted()
      return this.reject(`Host baseline recovery after the repair failed: ${errorMessage(error)}`)
    }
    this.revision = await hostRepairSnapshot(this.checkout)
    this.stage = "review"
    const evidence = [`Worker report (not acceptance):\n${this.report}`]
    if (recovered.length > 0) {
      evidence.push(`Host baseline recovery:\n${recovered.join("\n")}`)
    }
    evidence.push(
      "An independent reviewer must now verify the targeted plans and original refusal.",
    )
    return this.progress(evidence.join("\n"))
  }

  /**
   * Recover every required target's saved run onto the base the repair left, before
   * the review snapshot, so the reviewer judges and the host proves the recovered run.
   * A planning batch has no saved run.
   */
  private async recoverBaselines(): Promise<string[]> {
    if (this.options.draft) {
      return []
    }
    const reports: string[] = []
    await forEachSequentially(this.required, async (target) => {
      const report = await recoverRepairedRun(this.options.root, target)
      if (report !== undefined) {
        reports.push(report)
      }
    })
    return reports
  }

  private async review(
    instructions: string,
    required: readonly string[],
    signal: AbortSignal,
  ): Promise<TaskProgress> {
    const afterRepair = await this.changedRejection(
      "Repository changed after repair; re-establish and verify the repair before review",
    )
    if (afterRepair) {
      return afterRepair
    }
    this.reviewPasses += 1
    const reply = await this.worker("reviewer", instructions, signal)
    const afterReview = await this.changedRejection(
      "Reviewer changed the repository; review is invalid and the changes must be investigated, not accepted",
    )
    if (afterReview) {
      return afterReview
    }
    const parsed = parseReview(reply)
    // A reviewer's format error leaves the repair untouched, so only the review is repeated.
    if (!parsed) {
      return this.reviewAgain(`Invalid independent review report.\n${reply}`)
    }
    const { review, verdict } = parsed
    if (verdict.verdict !== "ACCEPT") {
      return this.reject(`Independent review did not accept:\n${reply}`)
    }
    if (!reviewProofs(review)) {
      return this.reviewAgain(
        `Reviewer acceptance has no valid targeted-plan proof record: ${reviewProofIssue(review)}.\n${reply}`,
      )
    }
    const claimed = [...new Set(review.targets as string[])]
    const omitted = required.filter((target) => !claimed.includes(target))
    if (omitted.length > 0) {
      return this.reviewAgain(
        `Independent review omitted host-required targets ${omitted.join(", ")}; every plan the repair was admitted for must be independently reviewed and is verified by the host regardless of the reviewer's targets.\n${reply}`,
      )
    }
    let executionEvidence: string[]
    try {
      // A planning batch is proven as approval proves it; a published repair verifies every
      // required plan plus any extra reviewer target, each exactly once.
      executionEvidence = await this.verifyTargets([...new Set([...required, ...claimed])], signal)
    } catch (error) {
      signal.throwIfAborted()
      // The reviewer finished; only the host's own proof failed, so do not blame role execution.
      return this.reject(
        `Host continuation proof failed after independent ACCEPT: ${errorMessage(error)}`,
      )
    }
    return this.accept(executionEvidence, reply, signal)
  }

  /**
   * A reviewer reply that cannot be accepted for its format alone: the repair is unchanged,
   * so the next advance spawns a fresh independent reviewer, until the review budget runs out.
   */
  private reviewAgain(evidence: string): TaskProgress {
    this.history.push(`review failure:\n${evidence}`)
    if (this.reviewPasses >= this.options.config.integrationReviewIterations) {
      return this.fail("Independent review budget exhausted")
    }
    return this.progress(
      `${this.history.join("\n\n")}\nThe repair is unchanged and was not rejected; a fresh independent reviewer must verify it.`,
    )
  }

  /**
   * Accept after an ACCEPT whose proofs passed: an unchanged repository is required, and a
   * planning batch is then recorded as reviewed at that commit so approval can land it.
   */
  private async accept(
    executionEvidence: readonly string[],
    reply: string,
    signal: AbortSignal,
  ): Promise<TaskProgress> {
    const afterProof = await this.changedRejection(
      "Repository changed during the final continuation proof; obtain fresh review",
    )
    if (afterProof) {
      return afterProof
    }
    let marked = ""
    if (this.options.draft) {
      try {
        const readyOid = await markDraftReviewed(this.options.draft)
        marked = `\nPlanning batch ${this.options.draft.branch} marked independently reviewed at ${readyOid}; approval can now land it.`
      } catch (error) {
        signal.throwIfAborted()
        return this.fail(
          `Host could not record the reviewed planning batch: ${errorMessage(error)}`,
        )
      }
    }
    const evidence = `Targeted plans repaired and independently verified.\n${executionEvidence.join("\n")}${marked}\n${this.report}\n${reply}`
    this.terminal = { stage: "done", done: true, evidence, outcome: { ok: true, detail: evidence } }
    return this.terminal
  }

  /**
   * Compare a fresh host snapshot with the repaired revision: a rejection with
   * `changed` when they differ, or undefined when the repository is unchanged.
   * @throws {HostSnapshotError} When the snapshot itself fails; {@link advance}
   * reports that as the host's fault, never a role's.
   */
  private async changedRejection(changed: string): Promise<TaskProgress | undefined> {
    const snapshot = await hostRepairSnapshot(this.checkout)
    if (snapshot === this.revision) {
      return undefined
    }
    return this.reject(changed)
  }

  /** Host-owned continuation and feasibility proofs for each target, in order. */
  private async verifyTargets(targets: string[], signal: AbortSignal): Promise<string[]> {
    // A planning batch has no saved run; its proofs are approval's proofs for the whole batch.
    if (this.options.draft) {
      return verifyDraftRepair(this.options.draft, this.options.root, signal)
    }
    const evidence: string[] = []
    await forEachSequentially(targets, async (target) => {
      await verifyFactoryRunRecovery(this.options.root, target)
      evidence.push(
        ...(await verifyRepairFeasibility(this.options.root, target, {
          signal,
          modelExists: this.options.modelExists,
          modelGrammar: this.api.modelGrammar,
        })),
      )
    })
    return evidence
  }

  private reject(evidence: string): TaskProgress {
    this.history.push(`${this.stage} failure:\n${evidence}`)
    this.stage = "architect"
    if (this.architectPasses >= this.options.config.integrationReviewIterations) {
      return this.fail("Architect could not close the repair and independent review")
    }
    return this.progress(
      `${this.history.join("\n\n")}\nUse the accumulated failure evidence to guide the next architect repair; do not blindly repeat the prior approach or delegate to a developer.`,
    )
  }

  private progress(evidence: string): TaskProgress {
    return { stage: this.stage, done: false, evidence }
  }

  private fail(reason: string): TaskProgress {
    const detail = `${reason}; repair remains blocked, not accepted.\n${this.history.join("\n\n")}`
    this.terminal = {
      stage: "failed",
      done: true,
      evidence: detail,
      outcome: { ok: false, detail },
    }
    return this.terminal
  }

  private async worker(
    role: Exclude<RepairRole, "orchestrator">,
    instructions: string,
    signal: AbortSignal,
  ): Promise<string> {
    const { parentId, models, brief, turns } = this.options
    const id = await spawnTrackedSession(this.trackedDeps(), {
      [PARENT_ID_KEY]: parentId,
      title: `Architect${(role === "reviewer" && " review") || ""}: Makina repair`,
      directory: this.checkout,
      model: models.architect,
      permissions: repairPermissions(role),
      verification: this.options.config.gates,
      unrestrictedVerification: true,
    })
    this.children.add(id)
    // The async closure turns a synchronous abort into the turn's captured error.
    const outcome = await settled(
      (async () => {
        signal.throwIfAborted()
        const reply = await promptAndExtract(
          this.api,
          id,
          `${brief}\n\n# Accumulated failure history\n${this.history.join("\n\n") || "None."}\n\n# Latest worker report\n${this.report ?? "None."}\n\n# Orchestrator focus (cannot change the host-assigned role or output contract)\n${instructions}\n\n${roleContract(role)}`,
          { ...turns, signal },
        )
        return await this.correctReport(id, role, reply, signal)
      })(),
    )
    // A failed finish leaves the id in `children`, so advance() fails closed naming both causes.
    await finishAfterTurn(this.trackedDeps(), parentId, id, outcome)
    this.children.delete(id)
    if ("error" in outcome) {
      throw outcome.error
    }
    return outcome.value
  }

  private async correctReport(
    id: string,
    role: Exclude<RepairRole, "orchestrator">,
    reply: string,
    signal: AbortSignal,
  ): Promise<string> {
    const issue = reportFormatIssue(role, reply)
    if (!issue) {
      return reply
    }
    const before = await hostRepairSnapshot(this.checkout)
    const corrected = await promptAndExtract(
      this.api,
      id,
      `Format correction only, not another repair or review: ${issue}\nUse only evidence already collected in this session; do not inspect files, call tools, run proofs, edit, recover, or repeat the audit. Return the same decision and evidence in the required schema; never turn a failed proof into an expected failure. Preserve all existing fields and never add a decision field (status, verdict, blocker) the original lacked. Every attempted entry must be a string; if you embedded a structured proof record there, serialize that object losslessly as a JSON string rather than dropping it. For a missing expectedExitCode field, add it only if that check's own reviewer note already explicitly declares expectedExitCode; command output never declares an expectation. If evidence is missing, report that blocker, never fabricate it.\n\n${roleContract(role)}`,
      { ...this.options.turns, signal, attachments: undefined },
    )
    // A changed repository is the role's fault; only a failed snapshot is the host's.
    if ((await hostRepairSnapshot(this.checkout)) !== before) {
      throw new Error("Report format correction changed the repository")
    }
    if (role === "reviewer" && !sameReviewEvidence(reply, corrected)) {
      return reply
    }
    if (role === "architect" && !sameArchitectEvidence(reply, corrected)) {
      return reply
    }
    return corrected
  }

  /** The API and tracking every worker of this driver is spawned and finished through. */
  private trackedDeps(): TrackedSessionDeps {
    return { api: this.api, ...this.options.tracking }
  }

  /**
   * Stop every nested worker on cancellation or plugin unload; transcripts remain inspectable.
   * Every child is attempted even when another fails; only confirmed finishes are released.
   * @throws {AggregateError} When any child's finish could not be confirmed.
   */
  async dispose(): Promise<void> {
    await settleAll(
      [...this.children].map((id) =>
        finishTrackedSession(this.trackedDeps(), this.options.parentId, id).then(() => {
          this.children.delete(id)
        }),
      ),
      "repair worker cleanup failed",
    )
  }
}

/**
 * Repair coordinators may only read and call makina_task to delegate: every action is denied
 * first, then read-only inspection and the host tool wrapper that carries makina_task are
 * allowed, and the side effects a coordinator must never take are denied again explicitly.
 * Repair architects keep the factory implementing architect's verification and edit authority
 * and its host-enforced denial of nested lifecycle runs (makina_implement, makina_plan and
 * makina_repair_feedback), so a repair cannot start a run that lands work behind its snapshot;
 * only makina_repair stays allowed, for the locked recovery path the repair packet requires.
 * Repair review architects keep
 * shell and gate authority to verify, but edits, delegation, lifecycle tools and factory
 * settings changes are denied up front, so read-only review is enforced rather than only
 * detected afterwards by the snapshot.
 */
function repairPermissions(role: RepairRole): PermissionRule[] {
  if (role === "architect") {
    return implementingArchitectRules().filter(
      (rule) => !(rule.action === MAKINA_PERMISSIONS.repair && rule.effect === "deny"),
    )
  }
  if (role === "reviewer") {
    return readOnlyArchitectRules()
  }
  return [
    { action: "*", resource: "*", effect: "deny" },
    // The host tool wrapper carries plugin tools; nested calls still enforce their permissions.
    ...["read", "grep", "glob", "execute"].map(
      (action): PermissionRule => ({ action, resource: "*", effect: "allow" }),
    ),
    // Shares the read-only architect deny list so the two cannot drift; makina_task is the
    // coordinator's one delegation channel and shell is additionally denied here.
    ...[
      ...READ_ONLY_ARCHITECT_DENIED_ACTIONS.filter((action) => action !== MAKINA_PERMISSIONS.task),
      "shell",
    ].map((action): PermissionRule => ({ action, resource: "*", effect: "deny" })),
    CHECKOUT_ONLY_RULE,
    { action: MAKINA_PERMISSIONS.task, resource: "*", effect: "allow" },
  ]
}

function roleContract(role: Exclude<RepairRole, "orchestrator">): string {
  if (role === "reviewer") {
    return `# Independent read-only repair review architect
For intentional negative tests, declare expectedExitCode explicitly and explain the expected refusal in that check's note (output holds only the command's actual output); never relabel a failed required proof as an expected result, and do not treat genuinely unfinished downstream implementation as a failed lifecycle repair when the run is safely resumable and its records remain pending.
The expectedExitCode must be a JSON field on each negative check, NOT merely text in output: {"command":"git merge-base --is-ancestor <commit> HEAD","exitCode":1,"expectedExitCode":1,"output":"actual output (empty if silent)","note":"why the failure is expected"} proves an intentionally absent ancestor; ordinary successful checks have exitCode:0 and expectedExitCode:0 (or omit expectedExitCode only when it is zero).
The repair protocol above is your verification checklist, NOT permission to edit or invoke recovery; inspect the actual repository independently, rerun the targeted plans' relevant validation and original refusal checks without starting implementation, and verify landing evidence, completion/dependency consistency, preserved scope, and worker claims against real command exit codes and output.
Reject incomplete repairs, fabricated completion, weakened requirements, or unexplained edits; a developer saying COMPLETE or passing syntax checks is not evidence the targeted plans are repaired; an unresolved implementation-resume failure cannot be excluded merely because a document change succeeded.
Audit every pending packet's feasibility, including unstarted tasks: independently derive bounds and units from source, verify compatibility witnesses and baseline preflight_checks, and trace each original failure to its actual correction; lifecycle consistency alone cannot justify ACCEPT, and contradictory acceptance must be repaired within authorized intent or remain a blocker.
Audit every pending task's complete execution route and the integration route: role assignment and actual permissions, prerequisite/setup ownership, first dependency install and lockfile creation, fresh sibling worktree preparation, exact proof command and its runner/input closure, review and joint acceptance constraints. Require execution_checks covering all pending tasks and $integration with approved static fixtures, real setup_checks and architect-only shell actions where needed; do not accept a manual installation in a different temporary directory as proof the host provisions actual worktrees. Require bootstrap/native/setup tasks to be assigned role: architect directly when developer tools cannot implement them. Verify saved structural failures against the preserved implementation's actual gate, not only a prototype; the host independently repeats that proof. A green baseline compatibility script or an orchestrator reaching dispatch is not full execution readiness.
Individually audit packet steps against declared execution operations: edit-only developers cannot perform exact filesystem copies of large/frozen artifacts, and host fixture seeding does not prove that authority. Require architect ownership and demonstrated actions for copy/shell operations. Prefer constraints: [{task, name, sources, checks}] with tracked real sources and baseline/narrow-sample proofs covering each pending task and $integration; inspect real gate/AST/API/policy constraints, required external names, boundary values, setup and runner authority, not unrelated generic tests or checker stubs. Feasibility does not require all future product gates or unfinished implementations to exist; the host executes the declared source-specific checks rather than automatically running packet/full-product acceptance. Legacy exact-gate witnesses opt into their one explicit command. Structural validation/loading and safe lifecycle recovery are separate from readiness, so older metadata can be repaired; verify saved integration landings and matching records before excluding accepted tasks, use the pinned integration baseline, and never publish those completions on the base. Saved failure replay still applies to all failed tasks; independence and pinned models remain mandatory.
Return only JSON: {"verdict":"ACCEPT"|"REJECT","findings":[{"title":"specific failure","file":"path","fix":"required correction","note":"observed command and output"}],"targets":["targeted plan slug"],"checks":[{"command":"independent proof command actually run","exitCode":0,"output":"actual output (empty if silent)","note":"optional reviewer explanation"}]}; ACCEPT requires zero findings, nonempty targets and checks, and successful relevant proofs of the targeted repair and original refusal; never edit, commit, recover lifecycle state, or spawn agents.`
  }
  return `# Architect repair worker
Inspect all prior evidence, diagnose the root cause, and perform the repair yourself, not merely advise or return it to another developer.
Architect output schema: {"status":"COMPLETE"|"FAILED","summary":"targeted plans, changes and actual proof results","attempted":["actual approach or command and result"],"reason":"empty only for COMPLETE","failed":["actual failed proof or blocker"]}. Both attempted and failed are arrays of strings, never objects; for COMPLETE use failed:[], and independent review verdicts belong to the reviewer, not inside attempted.
Return only JSON with status (COMPLETE or FAILED), summary (targeted plans, actual changes, commits, original refusal check and proof results), attempted (nonempty list of approaches/commands), reason (empty only for COMPLETE), and failed (nonempty failed proofs/blockers for FAILED, otherwise []); COMPLETE is only a worker claim and must still pass independent review.`
}

const INVALID_REPAIR_REPORT =
  "Invalid repair report: return one JSON object with status, summary, attempted, reason, and failed; preserve all diagnostics, with none missing or contradictory."

function reportFormatIssue(
  role: Exclude<RepairRole, "orchestrator">,
  reply: string,
): string | undefined {
  if (role === "architect") {
    if (parseDeveloperReport(reply)) {
      return undefined
    }
    return INVALID_REPAIR_REPORT
  }
  const parsed = parseReview(reply)
  if (!parsed) {
    return "Invalid review JSON: return one unambiguous verdict object."
  }
  if (parsed.verdict.verdict === "REJECT") {
    return undefined
  }
  return reviewProofIssue(parsed.review)
}

/** The reviewer's structured reply and its verdict, parsed together so one implies the other. */
function parseReview(
  reply: string,
): { review: Record<string, unknown>; verdict: Verdict } | undefined {
  const review = structuredReply(reply)
  let choice: Verdict | null
  if (review) {
    choice = parseVerdict(JSON.stringify(review))
  } else {
    choice = null
  }
  const verdict = choice
  if (review && verdict) {
    return { review, verdict }
  }
  return undefined
}

function reviewProofIssue(review: Record<string, unknown>): string | undefined {
  if (reviewProofs(review)) {
    return undefined
  }
  if (Array.isArray(review.checks)) {
    const index = review.checks.findIndex(
      // Only an observed integer exit code can disagree with its expectation; a missing
      // or malformed one falls through to the schema message naming `integer exitCode`.
      (check) =>
        isPlainRecord(check) &&
        Number.isInteger(check.exitCode) &&
        check.exitCode !== (check.expectedExitCode ?? 0),
    )
    if (index >= 0) {
      return `checks[${index}] has exitCode different from expectedExitCode (default 0); declare intentional negative-test expectedExitCode as a JSON field, not inside output`
    }
  }
  return "targets must be nonempty plan slugs and checks must contain command, integer exitCode, optional matching expectedExitCode, and output"
}

/** A formatting retry cannot rewrite the verdict, targets, findings, or observed command results. */
function sameReviewEvidence(original: string, corrected: string): boolean {
  const before = structuredReply(original)
  const after = structuredReply(corrected)
  if (!(before && after)) {
    return false
  }
  return isDeepStrictEqual(before, after) || sameAnnotatedProofs(before, after)
}

/** A reviewer-authored expectation inside a check's `note`, never inside the command's output. */
const EXPECTED_EXIT_ANNOTATION = /\bexpectedExitCode\s*[:=]\s*(-?\d+)\b/u

/** The only fields a format correction may add to an architect report: empty, evidence-free defaults. */
const FORMAT_ONLY_ARCHITECT_DEFAULTS: Readonly<Record<string, unknown>> = { reason: "", failed: [] }

/**
 * A formatting retry keeps the worker's own decision and evidence: the original must already
 * carry a valid status, every original field survives (attempted objects may only be serialized),
 * and nothing new is added except the empty `reason`/`failed` defaults, so a correction can never
 * fabricate a status, a blocker, or new failure evidence.
 */
function sameArchitectEvidence(original: string, corrected: string): boolean {
  const before = structuredReply(original)
  const after = structuredReply(corrected)
  if (!(before && after)) {
    return false
  }
  if (before.status !== "COMPLETE" && before.status !== "FAILED") {
    return false
  }
  const preserved = Object.entries(before).every(([key, value]) => {
    if (key === "attempted") {
      return sameAttemptedEvidence(value, after[key])
    }
    return isDeepStrictEqual(value, after[key])
  })
  return (
    preserved &&
    Object.keys(after)
      .filter((key) => !Object.hasOwn(before, key))
      .every(
        (key) =>
          Object.hasOwn(FORMAT_ONLY_ARCHITECT_DEFAULTS, key) &&
          isDeepStrictEqual(after[key], FORMAT_ONLY_ARCHITECT_DEFAULTS[key]),
      )
  )
}

function sameAttemptedEvidence(before: unknown, after: unknown): boolean {
  if (!(Array.isArray(before) && Array.isArray(after)) || before.length !== after.length) {
    return false
  }
  return before.every((entry: unknown, index) => {
    if (isDeepStrictEqual(entry, after[index])) {
      return true
    }
    if (!isPlainRecord(entry) || typeof after[index] !== "string") {
      return false
    }
    return isDeepStrictEqual(entry, parseJsonText(after[index]))
  })
}

function sameAnnotatedProofs(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): boolean {
  if (!(Array.isArray(before.checks) && Array.isArray(after.checks))) {
    return false
  }
  const normalized = before.checks.map((proof: unknown) => {
    if (!isPlainRecord(proof)) {
      return proof
    }
    if (proof.expectedExitCode !== undefined || typeof proof.note !== "string") {
      return proof
    }
    const expected = EXPECTED_EXIT_ANNOTATION.exec(proof.note)?.[1]
    if (expected === undefined) {
      return proof
    }
    return { ...proof, expectedExitCode: Number(expected) }
  })
  return isDeepStrictEqual({ ...before, checks: normalized }, after)
}

function reviewProofs(value: Record<string, unknown>): boolean {
  return (
    Array.isArray(value.targets) &&
    value.targets.length > 0 &&
    value.targets.every(
      (target) => typeof target === "string" && planDirectoryPattern.test(target),
    ) &&
    Array.isArray(value.checks) &&
    value.checks.length > 0 &&
    value.checks.every((proof: unknown) => {
      if (!isPlainRecord(proof)) {
        return false
      }
      return (
        typeof proof.command === "string" &&
        proof.command.trim() !== "" &&
        Number.isInteger(proof.exitCode) &&
        proof.exitCode === (proof.expectedExitCode ?? 0) &&
        typeof proof.output === "string" &&
        isOptionalString(proof.note)
      )
    })
  )
}

/** Separates free-text request words; plan slugs never contain these characters. */
const PLAN_REFERENCE_SEPARATORS = /[\s,;:()[\]{}<>"'`]+/u
/** A path naming a plan record directory, such as `./docs/plans/<slug>/PLAN.md`. */
const PLAN_RECORD_REFERENCE = new RegExp(`(?:^|/)${RegExp.escape(PLAN_RECORDS_ROOT)}/([^/]+)`, "u")

/**
 * Plan slugs a free-text repair request names explicitly, as bare slugs or record
 * paths. An all-numeric slug-shaped word such as a date is never bound from free
 * text, though an explicit `docs/plans/<slug>` record path still binds it.
 */
function namedRepairPlans(instructions: string): string[] {
  const slugs = instructions.split(PLAN_REFERENCE_SEPARATORS).flatMap((word) => {
    const token = word.replace(TRAILING_REFERENCE_PUNCTUATION, "")
    const record = PLAN_RECORD_REFERENCE.exec(token)?.[1]
    const slug = (record ?? token.split("/")[0] ?? "").replace(TRAILING_REFERENCE_PUNCTUATION, "")
    if (!planDirectoryPattern.test(slug)) {
      return []
    }
    if (record === undefined && numericSlugWordPattern.test(slug)) {
      return []
    }
    return [slug]
  })
  return [...new Set(slugs)]
}

/** An inclusive span of plan numbers; a span without `to` runs to the highest published plan. */
interface PlanNumberSpan {
  from: number
  to?: number
}

/** `9 and onwards`, `9+`, `9 onward`: a span open at the top. */
const OPEN_PLAN_NUMBER_SPAN =
  /(?<![\w.-])(\d{1,4})(?:\s*\+|\s+(?:and|&)\s+(?:onwards?|later|up|beyond|above|higher)\b|\s+onwards?\b)/gu
/** `from 9`, `from plan 9`: the same open span, spelled as a start point. */
const FROM_PLAN_NUMBER = /\bfrom\s+(?:plans?\s+)?(\d{1,4})\b/gu
/** `plans 9-12`, `plan 9 to 12`: a bounded span; the plan keyword keeps dates out. */
const BOUNDED_PLAN_NUMBERS = /\bplans?\s+(\d{1,4})\s*(?:-|–|—|to|through|\.\.)\s*(\d{1,4})\b/gu
/** `plan 9`, `plans 9`: one plan number. */
const SINGLE_PLAN_NUMBER = /\bplans?\s+(\d{1,4})\b/gu

/**
 * The numeric plan spans a free-text repair request names. Dates, slugs and
 * bare numbers without a plan keyword are not spans, so they never bind plans.
 */
function numericRepairSpans(instructions: string): PlanNumberSpan[] {
  const spans: PlanNumberSpan[] = []
  for (const [, from, to] of instructions.matchAll(BOUNDED_PLAN_NUMBERS)) {
    spans.push({ from: Number(from), to: Number(to) })
  }
  for (const [, from] of instructions.matchAll(OPEN_PLAN_NUMBER_SPAN)) {
    spans.push({ from: Number(from) })
  }
  for (const [, from] of instructions.matchAll(FROM_PLAN_NUMBER)) {
    spans.push({ from: Number(from) })
  }
  for (const [, number] of instructions.matchAll(SINGLE_PLAN_NUMBER)) {
    spans.push({ from: Number(number), to: Number(number) })
  }
  return spans
}

/** Whether a plan number lies inside any span. */
function inSpans(number: number, spans: readonly PlanNumberSpan[]): boolean {
  return spans.some((span) => number >= span.from && (span.to === undefined || number <= span.to))
}

function describeSpan(span: PlanNumberSpan): string {
  if (span.to === undefined) {
    return `${span.from} and onwards`
  }
  if (span.to === span.from) {
    return `${span.from}`
  }
  return `${span.from}-${span.to}`
}

/**
 * The host-owned repair scope, fixed at admission: every plan the request names
 * explicitly, or, when it names none, every published plan with an unlanded saved
 * run (including active or unreadable ones, so their verification fails closed).
 * Decimal plan numbers and all-numeric words such as dates in free text are too
 * ambiguous to bind and are not targets.
 * @throws {Error} When the request names a plan that does not exist under docs/plans.
 */
async function repairRequiredTargets(root: string, instructions: string): Promise<string[]> {
  const named = namedRepairPlans(instructions)
  const spans = numericRepairSpans(instructions)
  if (named.length === 0 && spans.length === 0) {
    return interruptedPlans(root)
  }
  const empty = spans.find((span) => span.to !== undefined && span.to < span.from)
  if (empty) {
    throw new Error(`refused: repair names an empty plan range ${describeSpan(empty)}`)
  }
  // A numbered request binds every published plan it spans, and refuses rather than binding none.
  const numbered = await numberedPlans(root, spans)
  if (spans.length > 0 && numbered.length === 0) {
    throw new Error(
      `refused: repair names plans ${spans.map(describeSpan).join(", ")}, but no published plan under ${PLAN_RECORDS_ROOT} matches`,
    )
  }
  await forEachSequentially(named, async (slug) => {
    await resolvePlanDir(root, planRecordDir(slug)).catch((error: unknown) => {
      throw new Error(
        `refused: repair names plan ${slug}, which is not a published plan under ${PLAN_RECORDS_ROOT}: ${errorMessage(error)}`,
        { cause: error },
      )
    })
  })
  return [...new Set([...numbered, ...named])]
}

/** Published plans whose number lies inside a span, in directory order. */
async function numberedPlans(root: string, spans: readonly PlanNumberSpan[]): Promise<string[]> {
  if (spans.length === 0) {
    return []
  }
  return (await existingPlans(root)).filter((name) => {
    const number = parsePlanNumber(name)
    return number !== undefined && inSpans(number, spans)
  })
}

async function interruptedPlans(root: string): Promise<string[]> {
  const slugs = (await factoryStateSlugs(root))
    .filter((slug) => planDirectoryPattern.test(slug))
    .sort(compareCodeUnits)
  const required = await Promise.all(
    slugs.map(async (slug) => {
      const published = await resolvePlanDir(root, planRecordDir(slug)).then(
        () => true,
        () => false,
      )
      if (!published) {
        return false
      }
      // Malformed state is still a required target: its verification must fail closed.
      const checkpoint = await loadCheckpoint(root, slug).catch(() => null)
      return checkpoint !== undefined && checkpoint?.phase !== "landed"
    }),
  )
  return slugs.filter((_, index) => required[index])
}

/**
 * Hash everything a read-only reviewer could change to influence host verification:
 * every ref, the live (non-prunable) worktree registry, the shared Git control state
 * of the common directory (config, hooks, info including exclude rules, object
 * alternates and the shallow boundary, which a shell-capable reviewer could
 * alter to change later host Git operations or hide untracked files), the root
 * and every owned factory checkout
 * (HEAD, branch, index, working tree and untracked bytes, recursing into
 * untracked nested repositories via {@link frameRepository}), plan records,
 * factory settings and every saved run checkpoint. Every git stream and entry is length-framed into
 * one running hash in sorted order, diffs never run configured diff programs,
 * and a missing protected record is framed as missing rather than refused.
 */
async function repairSnapshot(root: string): Promise<string> {
  const hash = createHash("sha256")
  const [refs, worktrees, control] = await Promise.all([
    gitOk(root, ["for-each-ref", "--format=%(refname) %(objectname)"]),
    listWorktrees(root),
    sharedControlDigest(root),
  ])
  // Host proofs prune stale registrations repository-wide, so only live ones are framed;
  // deleting a live checkout still changes this listing because it becomes prunable.
  const live = liveWorktreeListing(worktrees)
  for (const stream of [refs, live, control]) {
    frameRecord(hash, stream)
  }
  // frameRepository frames HEAD itself and fails closed when the root has none.
  await frameRepository(hash, root)
  const owned = await ownedWorktrees(root, live)
  frameRecord(hash, String(owned.length))
  // One running hash: owned checkouts and records are framed strictly in sorted order.
  await forEachSequentially(owned, async (path) => {
    frameRecord(hash, path)
    if ((await snapshotEntry(path, "")).kind === "missing") {
      frameRecord(hash, "missing")
    } else {
      await frameRepository(hash, path)
    }
  })
  const records = await protectedRecordPaths(root)
  frameRecord(hash, String(records.length))
  await framePaths(hash, root, records)
  return hash.digest("hex")
}

/**
 * The porcelain worktree listing without prunable records, which any
 * `git worktree prune` (including the host's own disposable-checkout cleanup)
 * may remove at any moment. A locked registration is never prunable and stays.
 */
function liveWorktreeListing(listing: string): string {
  return listing
    .split(WORKTREE_RECORD_SEPARATOR)
    .filter((record) => !parseWorktreeRecord(record)?.prunable)
    .join(WORKTREE_RECORD_SEPARATOR)
}

/**
 * Live registered worktrees inside the factory state directory; a locked
 * registration whose directory vanished is still listed and framed as missing.
 */
async function ownedWorktrees(root: string, listing: string): Promise<string[]> {
  const factories = [factoryDir(root), factoryDir(await realpath(root))]
  return parseWorktreeListing(listing)
    .map((record) => record.path)
    .filter((path) => factories.some((factory) => relativeInside(factory, path) !== undefined))
    .sort(compareCodeUnits)
}

/** Frame each entry in the given order; a vanished record is framed as missing, not refused. */
async function framePaths(hash: Hash, root: string, paths: string[]): Promise<void> {
  await forEachSequentially(paths, async (path) => {
    frameRecord(hash, JSON.stringify(await snapshotEntry(root, path)))
  })
}

/**
 * Plan records (tracked, untracked and ignored, so a self-ignoring `.gitignore`
 * cannot hide a forged record), factory settings and every saved checkpoint, sorted.
 */
async function protectedRecordPaths(root: string): Promise<string[]> {
  const listings = await Promise.all(
    [
      ["--cached", "--others", "--exclude-standard"],
      ["--others", "--ignored", "--exclude-standard"],
    ].map((selection) => gitOk(root, ["ls-files", "-z", ...selection, "--", PLAN_RECORDS_ROOT])),
  )
  const paths = [...new Set(listings.flatMap((listing) => listing.split("\0")).filter(Boolean))]
  const recordPrefix = `${PLAN_RECORDS_ROOT}/`
  const slugs = new Set([
    ...paths
      .filter((path) => path.startsWith(recordPrefix))
      .map((path) => path.slice(recordPrefix.length).split("/")[0])
      .filter((slug): slug is string => slug !== undefined && planDirectoryPattern.test(slug)),
    ...(await factoryStateSlugs(root)),
  ])
  return [
    ...paths.sort(),
    LOCAL_FACTORY_SETTINGS,
    ...[...slugs].sort().map((slug) => `${FACTORY_STATE_PATH}/${slug}/${CHECKPOINT_FILE}`),
  ]
}

export type { RepairModelRole, RepairRole }
export {
  namedRepairPlans,
  numericRepairSpans,
  RepairDriver,
  repairPermissions,
  repairRequiredTargets,
  repairSnapshot,
}
