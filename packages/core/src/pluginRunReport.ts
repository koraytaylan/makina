/** Delivery of a background run's settled outcome, or of its pending auto-resume, to the invoking conversation. */
import { backgroundRunKey, clearAutoResumeMarker } from "./backgroundRun.ts"
import { PRODUCT_NAME } from "./commandText.ts"
import { settledRunEnding } from "./deliveredEnding.ts"
import { errorMessage } from "./errorMessage.ts"
import { ACTIVITY_WARNINGS_PREFIX, LOCK_RELEASE_FAILED_PREFIX } from "./factory.ts"
import { manualResumeAdvice, STOPPED_REPORT_SEPARATOR } from "./factoryReport.ts"
import { journalFailure, journalPointer } from "./journal.ts"
import { ignoreRejection } from "./noop.ts"
import { implementInvocation } from "./permissions.ts"
import {
  type Log,
  MAX_AUTO_RESUME_ATTEMPTS,
  type RepairEnd,
  type RunDependencies,
  type RunEnding,
  type RunSettlement,
  type RunSupervision,
} from "./pluginContract.ts"
import { resumableCheckpoint } from "./pluginResumeState.ts"
import { superviseRun } from "./pluginSelfRepair.ts"
import { notifier } from "./sessionActivity.ts"
import { trackRunEnding } from "./supervisedRuns.ts"
import type { ToolCalling } from "./types.ts"

/**
 * Deliver a background run's settled outcome to its invoking conversation as
 * the framed final report. A run that settles failed is not final: it is
 * repaired automatically and admitted again (see `superviseRun`) until it
 * settles any other way, and only that last settlement is reported. A run a host unload stopped with a recorded resume
 * marker, a remaining reload budget and an auto-resumable checkpoint is not
 * final: the conversation gets one informational interruption notice keeping
 * the stop cause and progress, and the auto-resumed run delivers the final
 * report. A delivery failure goes to the plugin's no-op log sink, leaving no
 * trace because the host offers plugins no log API, and never escapes into the run.
 * While the run is unsettled the host may keep its invoking location loaded,
 * since a host may unload an idle instance location and this run with it; that
 * hold is released before the settlement is reported.
 *
 * The returned promise settles once the run settled and its report was delivered, and
 * resolves with how the run ended: a failed, yielded or unloaded run never landed, a run that
 * rests in review was delivered, and a run whose automatic repair the provider rejected
 * permanently halts whatever waits on it.
 */
function deliverRunReport(
  deps: RunDependencies,
  outcome: Promise<string>,
  supervision: RunSupervision,
  priorAttempts: number,
): Promise<RunEnding> {
  const { api, log, root } = deps
  const { relPath: planPath, slug } = deps.plan
  const notify = notifier(api, deps.invokingSessionID)
  const releaseLocation = supervision.keepRunLocationLoaded?.(deps) ?? (() => Promise.resolve())
  const settled = async (settlement: RunSettlement): Promise<RunEnding> => {
    await releaseLocation()
    if (settlement.repair?.kind === "yielded") {
      return "unfinished"
    }
    if (settlement.repair?.kind === "unloaded") {
      await notify.outcome(selfRepairUnloadedNotice(planPath))
      return "unfinished"
    }
    const { stopped, halted } = repairStop(settlement.repair)
    if ("error" in settlement) {
      journalFailure("run", settlement.error, { plan: planPath })
      await notify.report(
        `Makina factory failed for ${planPath}: ${errorMessage(settlement.error)}${stopped}${journalPointer()}`,
      )
      return halted ?? "unfinished"
    }
    const { attempts } = settlement
    if (await awaitsAutoResume({ root, slug, attempts, log })) {
      await notify.outcome(
        autoResumePendingNotice(deps.toolCalling, planPath, slug, settlement.text),
      )
      return "unfinished"
    }
    await notify.report(
      `Makina factory report for ${planPath}:\n\n${settlement.text}${stopped}${pointerAfter(stopped)}`,
    )
    // This final report already carries the manual-resume advice, so the next
    // instance's exhausted-budget notice would repeat it; a failed delivery
    // above keeps the marker so that notice remains the fallback.
    if (attempts !== undefined && attempts >= MAX_AUTO_RESUME_ATTEMPTS) {
      clearAutoResumeMarker(root, slug)
    }
    return halted ?? (await settledRunEnding(root, slug, log))
  }
  const delivered = superviseRun(deps, outcome, supervision, priorAttempts)
    .then(settled)
    .catch(async (error: unknown): Promise<RunEnding> => {
      await releaseLocation()
      journalFailure("report delivery", error, { plan: planPath })
      log(`makina background report delivery failed: ${errorMessage(error)}`)
      return "unfinished"
    })
  ignoreRejection(delivered)
  supervision.lifetime.hold(delivered)
  trackRunEnding(backgroundRunKey(root, slug), delivered)
  return delivered
}

/**
 * What a stopped automatic repair adds to a run's report, and `halted` when the provider
 * rejected it permanently; both are empty for a repair that did not stop.
 */
function repairStop(repair: RepairEnd | undefined): { stopped: string; halted?: "halted" } {
  if (repair?.kind !== "stopped") {
    return { stopped: "" }
  }
  const stopped = `\n\nAutomatic repair stopped: ${repair.reason}`
  if (repair.providerRejected) {
    return { stopped, halted: "halted" }
  }
  return { stopped }
}

/** Where the full record is, for a report that says the automatic repair gave the run up; empty otherwise. */
function pointerAfter(stopped: string): string {
  if (stopped === "") {
    return ""
  }
  return journalPointer()
}

/** The notice for a failed run whose automatic repair a host unload interrupted. */
function selfRepairUnloadedNotice(planPath: string): string {
  return `The automatic repair of ${planPath} was interrupted by a host plugin reload; the next ${PRODUCT_NAME} load of this repository continues repairing and resuming it.`
}

/**
 * Whether the next plugin instance will auto-resume a settled run: an unload
 * recorded its resume marker with `attempts` still under the reload budget and
 * the saved checkpoint is one only a host unload stopped. An unreadable
 * checkpoint is not resumable, so the final report is delivered rather than lost.
 */
async function awaitsAutoResume(input: {
  root: string
  slug: string
  attempts: number | undefined
  log: Log
}): Promise<boolean> {
  const { root, slug, attempts, log } = input
  if (attempts === undefined || attempts >= MAX_AUTO_RESUME_ATTEMPTS) {
    return false
  }
  try {
    return (await resumableCheckpoint(root, slug)) !== undefined
  } catch (error) {
    log(`makina auto-resume check for ${slug} failed: ${errorMessage(error)}`)
    return false
  }
}

/**
 * The interruption notice for a run awaiting auto-resume: the factory's stop
 * report with its cause, landed count and last integration action, whose
 * manual-resume advice is replaced because a manual start would race the
 * automatic one and reset its reload budget. Activity delivery warnings and a
 * run lock release failure note the factory appended after the advice are split
 * off first, at whichever of the two starts earliest, so the advice is still
 * found and removed, and are kept after the auto-resume sentence.
 */
function autoResumePendingNotice(
  toolCalling: ToolCalling,
  planPath: string,
  slug: string,
  text: string,
): string {
  const notesAt = Math.min(
    ...[ACTIVITY_WARNINGS_PREFIX, LOCK_RELEASE_FAILED_PREFIX]
      .map((prefix) => text.indexOf(prefix))
      .filter((index) => index !== -1),
    text.length,
  )
  const report = text.slice(0, notesAt)
  const warnings = text.slice(notesAt)
  const manualResume = `${STOPPED_REPORT_SEPARATOR}${manualResumeAdvice(toolCalling, slug)}`
  let body: string
  if (report.endsWith(manualResume)) {
    body = report.slice(0, -manualResume.length)
  } else {
    body = report
  }
  return `Makina factory run for ${planPath} was interrupted by a host plugin reload: ${body}; ${PRODUCT_NAME} keeps an automatic resume pending. If no ${PRODUCT_NAME} load of this repository follows, run ${implementInvocation(toolCalling, planPath)} to continue it; otherwise the next load resumes the run automatically and deliver its final report to this conversation.${warnings}`
}

export { autoResumePendingNotice, deliverRunReport, repairStop, selfRepairUnloadedNotice }
