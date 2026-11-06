/** The host-enforced repair driver: architect repair passes, independent review and host-verified acceptance. */
import { parseDeveloperReport } from "./developerReport.ts"
import { settleAll } from "./dispose.ts"
import { markDraftReviewed } from "./draftRepair.ts"
import { errorMessage } from "./errorMessage.ts"
import {
  finishTrackedSession,
  isRecoverableRoleSession,
  roleSessionLossLabel,
  type TrackedSessionDeps,
} from "./factoryRoleSessions.ts"
import type { ReadinessModelLookup } from "./feasibilityModels.ts"
import { HostSnapshotError } from "./hostSnapshotError.ts"
import type { PlanningRecord } from "./planningTypes.ts"
import { RepairLedger } from "./repairLedger.ts"
import { recoverRepairBaselines, verifyRepairTargets } from "./repairProofs.ts"
import { INVALID_REPAIR_REPORT, judgeReview } from "./repairReview.ts"
import type { RepairModels } from "./repairRoles.ts"
import { hostRepairSnapshot } from "./repairSnapshot.ts"
import { type RepairWorkerRole, runRepairWorker } from "./repairWorker.ts"
import { roleMilestone, taskRoleApi } from "./sessionActivity.ts"
import type { PromptOptions, SessionApi } from "./sessions.ts"
import type { TaskDriver, TaskProgress } from "./taskOrchestratorTypes.ts"
import type { FactoryConfig } from "./types.ts"

/** One repair scope and its pinned roles; workers never own acceptance or factory lifecycle state. */
interface RepairDriverOptions {
  api: SessionApi
  root: string
  parentId: string
  brief: string
  config: FactoryConfig
  models: RepairModels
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
  /** The toolchains every worker's shell keeps, fixed at admission; absent keeps every home toolchain. */
  toolchains?: readonly string[]
  /** Records each worker this driver spawns, so a stop interrupts it immediately; absent records nothing. */
  tracking?: Omit<TrackedSessionDeps, "api">
  /**
   * The host drives this repair with no coordinator: `parentId` is the invoking conversation,
   * which keeps the role milestones a coordinator never sees, and a lost role restarts its stage.
   */
  drivesStages?: true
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
  private readonly ledger: RepairLedger
  private report?: string
  private revision = ""
  private readonly required: readonly string[]

  constructor(options: RepairDriverOptions) {
    this.options = options
    this.required = [...new Set(options.requiredTargets)]
    if (options.drivesStages) {
      this.api = options.api
    } else {
      this.api = taskRoleApi(options.api, options.parentId)
    }
    this.ledger = new RepairLedger(options.config)
  }

  /** The checkout workers repair and snapshots: the draft's planning checkout, else the invoking root. */
  private get checkout(): string {
    return this.options.draft?.directory ?? this.options.root
  }

  /** Only the bound orchestrator or the host's stage drive advances workers; success requires a fresh, unchanged review snapshot. */
  async advance(instructions: string, signal: AbortSignal): Promise<TaskProgress> {
    if (this.ledger.terminal) {
      return this.ledger.terminal
    }
    signal.throwIfAborted()
    try {
      if (this.ledger.stage === "review") {
        return await this.review(instructions, this.required, signal)
      }
      return await this.repair(instructions, signal)
    } catch (error) {
      signal.throwIfAborted()
      if (this.children.size > 0) {
        return this.ledger.fail(`Role cleanup could not be confirmed: ${errorMessage(error)}`)
      }
      if (error instanceof HostSnapshotError) {
        return this.ledger.reject(`Host repair snapshot failed: ${error.message}`)
      }
      if (this.options.drivesStages && isRecoverableRoleSession(error)) {
        return this.recoverSession(error)
      }
      return this.ledger.reject(`Role execution failed: ${errorMessage(error)}`)
    }
  }

  /** Restart the stage whose role session `error` lost, telling the conversation while the budget lasts. */
  private async recoverSession(error: unknown): Promise<TaskProgress> {
    const { stage } = this.ledger
    const loss = `A repair ${stage} role session ${roleSessionLossLabel(error)}`
    const progress = this.ledger.recoverSession(`${loss}: ${errorMessage(error)}`)
    if (!progress.done) {
      const notice = `${loss}; the host is restarting the stage in a fresh session.`
      await roleMilestone(this.api, this.options.parentId, notice, {
        stage,
        recovery: this.ledger.sessionRecoveries,
      })
    }
    return progress
  }

  /** Redirect a deadlocked repair to a fresh architect pass, never bypassing independent review. */
  escalate(instructions: string, signal: AbortSignal): Promise<TaskProgress> {
    signal.throwIfAborted()
    if (this.ledger.terminal) {
      return Promise.resolve(this.ledger.terminal)
    }
    this.ledger.stage = "architect"
    this.ledger.history.push(
      `Orchestrator escalation: ${instructions || "Repair is deadlocked; diagnose and take over directly."}`,
    )
    return Promise.resolve(this.ledger.progress(this.ledger.history.join("\n\n")))
  }

  private async repair(instructions: string, signal: AbortSignal): Promise<TaskProgress> {
    if (this.ledger.architectBudgetSpent()) {
      return this.ledger.fail("Architect repair/review budget exhausted")
    }
    this.ledger.architectPasses += 1
    this.report = await this.worker("architect", instructions, signal)
    const report = parseDeveloperReport(this.report)
    if (!report) {
      return this.ledger.fail(
        `${INVALID_REPAIR_REPORT} The single format correction did not produce a valid report.\n${this.report}`,
      )
    }
    if (report.status !== "COMPLETE") {
      return this.ledger.reject(`Repair attempt did not complete:\n${this.report}`)
    }
    let recovered: string[]
    try {
      recovered = await recoverRepairBaselines(this.options, this.required)
    } catch (error) {
      signal.throwIfAborted()
      return this.ledger.reject(
        `Host baseline recovery after the repair failed: ${errorMessage(error)}`,
      )
    }
    this.revision = await hostRepairSnapshot(this.checkout)
    this.ledger.stage = "review"
    const evidence = [`Worker report (not acceptance):\n${this.report}`]
    if (recovered.length > 0) {
      evidence.push(`Host baseline recovery:\n${recovered.join("\n")}`)
    }
    evidence.push(
      "An independent reviewer must now verify the targeted plans and original refusal.",
    )
    return this.ledger.progress(evidence.join("\n"))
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
    this.ledger.reviewPasses += 1
    const reply = await this.worker("reviewer", instructions, signal)
    const afterReview = await this.changedRejection(
      "Reviewer changed the repository; review is invalid and the changes must be investigated, not accepted",
    )
    if (afterReview) {
      return afterReview
    }
    const judged = judgeReview(reply, required)
    if (judged.kind === "again") {
      return this.ledger.reviewAgain(judged.evidence)
    }
    if (judged.kind === "reject") {
      return this.ledger.reject(judged.evidence)
    }
    let executionEvidence: string[]
    try {
      // A planning batch is proven as approval proves it; a published repair verifies every
      // required plan plus any extra reviewer target, each exactly once.
      executionEvidence = await verifyRepairTargets(
        this.options,
        [...new Set([...required, ...judged.claimed])],
        { signal, modelGrammar: this.api.modelGrammar },
      )
    } catch (error) {
      signal.throwIfAborted()
      // The reviewer finished; only the host's own proof failed, so do not blame role execution.
      return this.ledger.reject(
        `Host continuation proof failed after independent ACCEPT: ${errorMessage(error)}`,
      )
    }
    return this.accept(executionEvidence, reply, signal)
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
        return this.ledger.fail(
          `Host could not record the reviewed planning batch: ${errorMessage(error)}`,
        )
      }
    }
    const evidence = `Targeted plans repaired and independently verified.\n${executionEvidence.join("\n")}${marked}\n${this.report}\n${reply}`
    this.ledger.terminal = {
      stage: "done",
      done: true,
      evidence,
      outcome: { ok: true, detail: evidence },
    }
    return this.ledger.terminal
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
    return this.ledger.reject(changed)
  }

  /** One worker turn, prompted with this driver's brief and the evidence accumulated so far. */
  private worker(
    role: RepairWorkerRole,
    instructions: string,
    signal: AbortSignal,
  ): Promise<string> {
    const { parentId, models, brief, turns, config } = this.options
    const context = {
      deps: this.trackedDeps(),
      parentId,
      checkout: this.checkout,
      model: models.architect,
      gates: config.gates,
      toolchains: this.options.toolchains,
      drivesStages: this.options.drivesStages,
      brief,
      turns,
      history: this.ledger.history,
      report: this.report,
      children: this.children,
    }
    return runRepairWorker(context, role, instructions, signal)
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

export { RepairDriver }
