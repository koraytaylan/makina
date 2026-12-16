/** The host-enforced repair driver: architect repair passes, independent review and host-verified acceptance. */
import { liftAutomaticRepairStop } from "./checkpointStop.ts"
import { disprovedCompletion, parseDeveloperReport } from "./developerReport.ts"
import { settleAll } from "./dispose.ts"
import { commitDraftRepair, markDraftReviewed } from "./draftRepair.ts"
import { errorMessage } from "./errorMessage.ts"
import { excerpt } from "./excerpt.ts"
import { gateMilestones } from "./factoryReporters.ts"
import {
  finishTrackedSession,
  isRecoverableRoleSession,
  roleSessionLossLabel,
  type TrackedSessionDeps,
} from "./factoryRoleSessions.ts"
import { revParse } from "./gitRepository.ts"
import { repairCommittedHostConfiguration } from "./hostConfigurationChanges.ts"
import { HostSnapshotError } from "./hostSnapshotError.ts"
import { repairResumeBlockers } from "./repairBlockers.ts"
import { repairPassNote, repairProofReport } from "./repairCard.ts"
import type { RepairDriverOptions } from "./repairDriverOptions.ts"
import { openRepairJournal, type RepairJournalFile } from "./repairJournal.ts"
import { RepairJournalError } from "./repairJournalError.ts"
import { RepairLedger } from "./repairLedger.ts"
import { recoverRepairBaselines, verifyRepairTargets } from "./repairProofs.ts"
import { readableRepairReply, readableReviewReply } from "./repairReadable.ts"
import { INVALID_REPAIR_REPORT, judgeReview } from "./repairReview.ts"
import { hostRepairSnapshot } from "./repairSnapshot.ts"
import { type RepairWorkerRole, runRepairWorker } from "./repairWorker.ts"
import { forEachSequentially } from "./sequential.ts"
import { roleMilestone } from "./sessionActivity.ts"
import type { SessionApi } from "./sessions.ts"
import { structuredReply } from "./structuredReply.ts"
import type { TaskDriver, TaskProgress } from "./taskDriveTypes.ts"

/** Host-enforced architect repair/review loop, with bounded passes and independent acceptance. */
/** Longest outcome or failure a diagnostics line quotes; the full text stays in the repair's record. */
const MAX_NOTE_CHARACTERS = 300
/** Longest text the chat shows for one repair report or failure; the journal keeps the rest. */
const MAX_CHAT_CHARACTERS = 400
/** Longest text the chat shows for a failed host proof, whose cause can sit past the first lines. */
const MAX_PROOF_FAILURE_CHARACTERS = 1200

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
  private readonly journal: RepairJournalFile
  private reported?: TaskProgress
  /** The head of the checkout the repair works in before its first architect pass, to judge the commits since. */
  private startedAt?: string
  private journaledHistory = 0
  /**
   * The error of the failed stage that ended this repair, so its caller can tell a repair lost to
   * a role turn from a judged one; a repair still open, or ended by a judgement, has none.
   */
  endedOn?: unknown

  constructor(options: RepairDriverOptions) {
    this.options = options
    this.required = [...new Set(options.requiredTargets)]
    this.api = options.api
    this.ledger = new RepairLedger(options.config)
    this.journal = openRepairJournal(
      options.root,
      options.draft?.branch ?? this.required.join(", "),
    )
  }

  /** The checkout workers repair and snapshots: the draft's planning checkout, else the invoking root. */
  private get checkout(): string {
    return this.options.draft?.directory ?? this.options.root
  }

  /** Only the host's stage drive advances workers; success requires a fresh, unchanged review snapshot. */
  async advance(signal: AbortSignal): Promise<TaskProgress> {
    if (this.ledger.terminal) {
      return this.reported ?? this.ledger.terminal
    }
    try {
      await this.note(`${this.ledger.stage} stage started`)
      const progress = await this.step(signal)
      await this.journalHistory()
      if (progress.done) {
        let verdict = "not accepted"
        if (progress.outcome?.ok === true) {
          verdict = "accepted"
        }
        await this.note(
          `finished ${verdict}: ${excerpt(progress.outcome?.detail ?? "", MAX_NOTE_CHARACTERS)}`,
        )
      }
      if (!progress.done) {
        return progress
      }
      // The reported terminal is kept, so every later call returns the same object.
      const journalLine = `\nRepair journal: ${this.journal.path}`
      this.reported = {
        ...progress,
        evidence: `${progress.evidence}${journalLine}`,
        ...(progress.outcome && {
          outcome: { ...progress.outcome, detail: `${progress.outcome.detail}${journalLine}` },
        }),
      }
      return this.reported
    } catch (error) {
      if (!(error instanceof RepairJournalError)) {
        throw error
      }
      signal.throwIfAborted()
      return this.ledger.fail(`Repair journal could not be written: ${error.message}`)
    }
  }

  /** Journal the ledger's failure history entries not yet recorded, so the chat can show a short tail. */
  private async journalHistory(): Promise<void> {
    const { history } = this.ledger
    await forEachSequentially(history.slice(this.journaledHistory), (entry) =>
      this.journal.note("history", entry),
    )
    this.journaledHistory = history.length
  }

  /** Append one entry to this repair's durable journal, so a run waiting on a host step is visible. */
  private note(message: string): Promise<void> {
    return this.journal.note(this.ledger.stage, message)
  }

  private async step(signal: AbortSignal): Promise<TaskProgress> {
    try {
      if (this.ledger.stage === "review") {
        return await this.review(this.required, signal)
      }
      return await this.repair(signal)
    } catch (error) {
      if (error instanceof RepairJournalError) {
        throw error
      }
      signal.throwIfAborted()
      if (this.children.size > 0) {
        return this.ledger.fail(`Role cleanup could not be confirmed: ${errorMessage(error)}`)
      }
      if (error instanceof HostSnapshotError) {
        return this.ledger.reject(`Host repair snapshot failed: ${error.message}`)
      }
      let progress: TaskProgress
      if (isRecoverableRoleSession(error)) {
        progress = await this.recoverSession(error)
      } else {
        progress = this.ledger.reject(`Role execution failed: ${errorMessage(error)}`)
      }
      if (progress.done) {
        this.endedOn = error
      }
      return progress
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

  private rejectedOrInvalidArchitectReport(reply: string): TaskProgress | undefined {
    const report = parseDeveloperReport(reply) ?? disprovedCompletion(reply)
    if (!report) {
      if (structuredReply(reply) === null) {
        return this.ledger.reject(
          `Architect reply was not a structured report:\n${readableRepairReply(reply)}`,
        )
      }
      return this.ledger.fail(
        `${INVALID_REPAIR_REPORT} The single format correction did not produce a valid report.\n${reply}`,
      )
    }
    if (report.status !== "COMPLETE") {
      return this.ledger.reject(`Repair attempt did not complete:\n${readableRepairReply(reply)}`)
    }
    return undefined
  }

  private async repair(signal: AbortSignal): Promise<TaskProgress> {
    if (this.ledger.architectBudgetSpent()) {
      return this.ledger.exhausted("Architect repair/review budget exhausted")
    }
    this.ledger.architectPasses += 1
    this.options.reportStage?.(
      "repair",
      repairPassNote(this.ledger.architectPasses, this.ledger.history.at(-1)),
    )
    this.startedAt ??= await revParse(this.checkout, "HEAD")
    this.report = await this.worker("architect", signal)
    const invalid = this.rejectedOrInvalidArchitectReport(this.report)
    if (invalid !== undefined) {
      return invalid
    }
    const committed = await repairCommittedHostConfiguration(this.checkout, this.startedAt)
    if (committed !== undefined) {
      return this.ledger.reject(committed)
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
    if (this.options.draft) {
      // Committed before review, so the reviewer and the continuation proof judge the batch's own commit.
      try {
        await commitDraftRepair(this.options.draft)
      } catch (error) {
        signal.throwIfAborted()
        return this.ledger.reject(
          `Host could not commit the repaired planning batch: ${errorMessage(error)}`,
        )
      }
    }
    await roleMilestone(
      this.api,
      this.options.parentId,
      "Repair: checking the checkouts and plan records for changes.",
      { stage: "snapshot" },
    )
    this.revision = await hostRepairSnapshot(this.checkout)
    this.ledger.stage = "review"
    const evidence = [`Worker report (not acceptance):\n${readableRepairReply(this.report)}`]
    if (recovered.length > 0) {
      evidence.push(`Host baseline recovery:\n${recovered.join("\n")}`)
    }
    evidence.push(
      "An independent reviewer must now verify the targeted plans and original refusal.",
    )
    return this.ledger.progress(evidence.join("\n"))
  }

  private async review(required: readonly string[], signal: AbortSignal): Promise<TaskProgress> {
    const afterRepair = await this.changedRejection(
      "Repository changed after repair; re-establish and verify the repair before review",
    )
    if (afterRepair) {
      return afterRepair
    }
    this.ledger.reviewPasses += 1
    this.options.reportStage?.("review", repairPassNote(this.ledger.reviewPasses))
    const reply = await this.worker("reviewer", signal)
    await this.note("reviewer replied")
    if (reply.trim() === (this.report ?? "").trim() || parseDeveloperReport(reply)) {
      // A repair report read back as the review is a stale turn, not a verdict.
      return this.ledger.reviewAgain(
        "The reviewer returned a repair report, not a review; the review is repeated.",
      )
    }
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
      return this.ledger.reject(judged.evidence, judged.findings)
    }
    let executionEvidence: string[]
    await this.note("host continuation proof started")
    this.options.reportStage?.("proof", "host continuation proof")
    try {
      await using notices = gateMilestones(this.api, this.options.parentId, signal)
      // A planning batch is proven as approval proves it; a published repair verifies every
      // required plan plus any extra reviewer target, each exactly once.
      executionEvidence = await verifyRepairTargets(
        this.options,
        [...new Set([...required, ...judged.claimed])],
        {
          signal,
          modelGrammar: this.api.modelGrammar,
          onProgress: repairProofReport(notices.post, this.options.reportStage),
        },
      )
      await this.note("host continuation proof passed")
    } catch (error) {
      signal.throwIfAborted()
      await this.note(
        `host continuation proof failed: ${excerpt(errorMessage(error), MAX_NOTE_CHARACTERS)}`,
      )
      // The reviewer finished; only the host's own proof failed, so do not blame role execution.
      await this.journal.note("proof failed", errorMessage(error))
      return this.ledger.reject(
        `Host continuation proof failed after independent ACCEPT: ${excerpt(errorMessage(error), MAX_PROOF_FAILURE_CHARACTERS)}`,
      )
    }
    return this.accept(executionEvidence, reply, signal)
  }

  /**
   * The last host steps of an accepted repair of saved runs: none may still stop on a blocker at
   * resume, and only then is the automatic repair's stop marker lifted, so a repair that is not
   * accepted lifts nothing. Returns the failure that ends the repair, if any.
   */
  private async settleSavedRuns(signal: AbortSignal): Promise<TaskProgress | undefined> {
    const { root, config } = this.options
    let remaining: string[]
    try {
      remaining = await repairResumeBlockers(root, this.required, config.taskAmendments)
    } catch (error) {
      signal.throwIfAborted()
      return this.ledger.fail(
        `Host could not check the blockers the repaired run would stop on: ${errorMessage(error)}`,
      )
    }
    if (remaining.length > 0) {
      return this.ledger.fail(
        `The repaired run would stop on a blocker that repair did not clear: ${remaining.join("; ")}`,
      )
    }
    try {
      await forEachSequentially(this.required, (slug) => liftAutomaticRepairStop(root, slug))
    } catch (error) {
      signal.throwIfAborted()
      return this.ledger.fail(
        `Host could not lift the automatic repair's stop marker: ${errorMessage(error)}`,
      )
    }
    return undefined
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
        marked = `Planning batch ${this.options.draft.branch} marked independently reviewed at ${readyOid}; approval can now land it.`
      } catch (error) {
        signal.throwIfAborted()
        return this.ledger.fail(
          `Host could not commit or record the reviewed planning batch: ${errorMessage(error)}`,
        )
      }
    }
    // The chat gets the outcome; the host's proof output is kept in full in the journal.
    await forEachSequentially(executionEvidence, (line) => this.journal.note("proof", line))
    if (!this.options.draft) {
      const unsettled = await this.settleSavedRuns(signal)
      if (unsettled) {
        return unsettled
      }
    }
    const evidence = [
      "Repair verified: host proofs passed.",
      marked.trim(),
      `Architect: ${excerpt(readableRepairReply(this.report ?? ""), MAX_CHAT_CHARACTERS)}`,
      readableReviewReply(reply),
    ]
      .filter((line) => line !== "")
      .join("\n")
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
    await roleMilestone(
      this.api,
      this.options.parentId,
      "Repair: checking the checkouts and plan records after the architect's turn.",
      { stage: "snapshot" },
    )
    const snapshot = await hostRepairSnapshot(this.checkout)
    if (snapshot === this.revision) {
      return undefined
    }
    return this.ledger.reject(changed)
  }

  /** One worker turn, prompted with this driver's brief and the evidence accumulated so far. */
  private worker(role: RepairWorkerRole, signal: AbortSignal): Promise<string> {
    const { parentId, models, brief, turns, config } = this.options
    const context = {
      deps: this.trackedDeps(),
      parentId,
      checkout: this.checkout,
      model: models.architect,
      gates: config.gates,
      toolchains: this.options.toolchains,
      brief,
      turns,
      history: this.ledger.history,
      report: this.report,
      children: this.children,
      draft: this.options.draft !== undefined,
      agent: { sink: this.options.reportAgent, note: this.passNote(role) },
    }
    return runRepairWorker(context, role, signal)
  }

  /** The pass a worker of `role` works on, as its row on the repair's card names it. */
  private passNote(role: RepairWorkerRole): string {
    if (role === "architect") {
      return `pass ${this.ledger.architectPasses}`
    }
    return `pass ${this.ledger.reviewPasses}`
  }

  /** Whether `sessionId` is a worker this driver spawned whose finish is not yet confirmed. */
  holdsWorker(sessionId: string): boolean {
    return this.children.has(sessionId)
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
