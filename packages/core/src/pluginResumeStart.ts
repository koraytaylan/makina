/** Judging and admitting a marked run once no live run lock guards its checkpoint. */

import {
  type AutoResumeMarker,
  autoModeField,
  clearAutoResumeMarker,
  readAutoResumeMarker,
} from "./backgroundRun.ts"
import { acquireSelfRepairLock } from "./checkpointLock.ts"
import { requestStop, stopRequested } from "./checkpointStop.ts"
import { asRefusal, errorMessage, isRefusal } from "./errorMessage.ts"
import { INVOKING_SESSION_ID_KEY } from "./externalKeys.ts"
import { admitBackgroundRun, runDependencies } from "./pluginAdmission.ts"
import { repairRefusedAdmission } from "./pluginAdmissionRepair.ts"
import { startAutoModeInBackground } from "./pluginAutoImplement.ts"
import {
  type LoadedResume,
  MAX_AUTO_RESUME_ATTEMPTS,
  type ResumableCheckpoint,
  type ResumeInput,
  type ResumeOutcome,
  type RunDependencies,
  type RunEnding,
} from "./pluginContract.ts"
import { reportingCheckpoint } from "./pluginResumeInput.ts"
import {
  clearedResumeAdvice,
  noticeResumeNotStarted,
  retainedResumeAdvice,
} from "./pluginResumeNotices.ts"
import { failedRunReport, resumableCheckpoint, retainRefusedMarker } from "./pluginResumeState.ts"
import { deliverRunReport } from "./pluginRunReport.ts"
import { roleMilestone } from "./sessionActivity.ts"
import type { SessionApi } from "./sessions.ts"

/** Show that a resumed run is being loaded, in the chat it reports to, before its plan is read. */
function announceResume(api: SessionApi, sessionId: string, slug: string): Promise<void> {
  return roleMilestone(
    api,
    sessionId,
    `Resuming plan ${slug}: loading its plan and settings before admission.`,
    {
      stage: "resume",
    },
  )
}

/**
 * Write the stop marker that keeps a later load from adopting a failed run whose repair spent its
 * reload budget, under the self-repair lock the marker needs a live target for, as an exhausted
 * repair budget does. A marker a person wrote once that lock made the plan stoppable holds the run
 * back as well, and stays theirs.
 * @returns Whether a marker holds the run back; a failure is logged.
 */
async function holdBackRepair(input: ResumeInput): Promise<boolean> {
  const { log, root, slug } = input
  try {
    const release = await acquireSelfRepairLock(root, slug)
    try {
      if (!(await stopRequested(root, slug))) {
        await requestStop(root, slug, "automatic-repair")
      }
    } finally {
      await release()
    }
    return true
  } catch (error) {
    log(
      `makina could not hold back the repair of ${slug}, so its automatic resume is kept: ${errorMessage(error)}`,
    )
    return false
  }
}

/**
 * Give up a resume the person stopped on the view: its marker is cleared, a failed run is held back
 * from a later load's adoption, and the conversation is told.
 */
async function declineStoppedResume(input: ResumeInput, loaded: LoadedResume): Promise<"skipped"> {
  const { root, slug } = input
  const saved = loaded.checkpoint ?? (await resumableCheckpoint(root, slug))
  if (saved?.phase === "failed" && !(await holdBackRepair(input))) {
    return "skipped"
  }
  clearAutoResumeMarker(root, slug)
  if (saved !== undefined) {
    const checkpoint = await reportingCheckpoint(input, saved)
    await noticeResumeNotStarted(
      { ...input, checkpoint, gaveUp: undefined },
      "skipped because you stopped it",
    )
  }
  return "skipped"
}

/**
 * Judge and start a marked run once no live lock guards its checkpoint: a
 * checkpoint that a host unload did not stop clears the marker, a kill-switch
 * marker left by a stop requested while the unloaded predecessor drained clears
 * it and tells the conversation, an exhausted reload budget does the same (and
 * holds a failed run back with its stop marker), and otherwise the run is
 * admitted with the attempts its freshly read marker records.
 */
async function resumeReleasedRun(input: ResumeInput, loaded: LoadedResume): Promise<ResumeOutcome> {
  const { root, slug } = input
  const saved = await resumableCheckpoint(root, slug)
  const checkpoint = saved && (await reportingCheckpoint(input, saved))
  loaded.checkpoint = checkpoint
  if (!checkpoint) {
    clearAutoResumeMarker(root, slug)
    return "not-resumable"
  }
  // The predecessor's start cleared older markers and its stop monitor was
  // already stopping for the unload, so a present marker is a user or dashboard
  // stop that its checkpoint could not record; the next start clears it.
  if (await stopRequested(root, slug)) {
    clearAutoResumeMarker(root, slug)
    await noticeResumeNotStarted(
      { ...input, checkpoint, gaveUp: undefined },
      "skipped because a stop was requested while the unloaded run was stopping",
    )
    return "skipped"
  }
  const marker = readAutoResumeMarker(root, slug)
  if (!marker) {
    return "abandoned"
  }
  if (input.stopped?.aborted) {
    return declineStoppedResume(input, loaded)
  }
  if (marker.attempts >= MAX_AUTO_RESUME_ATTEMPTS) {
    if (checkpoint.phase === "failed" && !(await holdBackRepair(input))) {
      return "skipped"
    }
    clearAutoResumeMarker(root, slug)
    await noticeResumeNotStarted(
      { ...input, checkpoint },
      `skipped after ${marker.attempts} host reload attempts`,
    )
    return "skipped"
  }
  return startResumedRun(input, checkpoint, marker)
}

/** Continue auto mode on the remaining plans once `ending` settles, when the unloaded run was under auto mode. */
function continueAutoModeIfNeeded(
  input: ResumeInput,
  dependencies: RunDependencies,
  ending: Promise<RunEnding>,
  auto: ReadonlySet<string> | undefined,
): void {
  if (!auto) {
    return
  }
  startAutoModeInBackground(
    input,
    {
      sessionId: dependencies[INVOKING_SESSION_ID_KEY],
      root: input.root,
      planFilter: dependencies.config.planFilter,
    },
    { slug: input.slug, ending, visited: auto },
  )
}

/**
 * Deliver a resumed run's report and, when auto mode started the run before the reload, let
 * auto mode carry on with the remaining plans once the run settled, under the plan filter of the
 * settings the resumed run read.
 */
function deliverResumedReport(
  input: ResumeInput,
  dependencies: RunDependencies,
  outcome: Promise<string>,
  prior: AutoResumeMarker & {
    readonly onRepairLockAcquired?: () => void
  },
): void {
  const supervision = {
    ...input,
    ...autoModeField(prior.auto),
    repairBudget: prior.repairBudget,
    ...(prior.onRepairLockAcquired !== undefined && {
      onRepairLockAcquired: prior.onRepairLockAcquired,
    }),
  }
  const ending = deliverRunReport(dependencies, outcome, supervision, prior.attempts)
  continueAutoModeIfNeeded(input, dependencies, ending, prior.auto)
}

/** An unload interrupted this failed run's automatic repair: continue the repair, not the run. */
function resumeFailedRepair(
  input: ResumeInput,
  checkpoint: ResumableCheckpoint,
  dependencies: RunDependencies,
  prior: AutoResumeMarker,
): "started" {
  deliverResumedReport(input, dependencies, Promise.resolve(failedRunReport(checkpoint)), {
    ...prior,
    onRepairLockAcquired: () => clearAutoResumeMarker(input.root, input.slug),
  })
  return "started"
}

/** Record the outcome of an unrepairable resume refusal and notify the invoking session. */
async function handleRefusedResume(
  input: ResumeInput,
  checkpoint: ResumableCheckpoint,
  message: string,
): Promise<"refused"> {
  const { api, gaveUp, log, root, slug, toolCalling } = input
  // A kill-switch stop during preflight returns like a refusal but is labelled as the stop it is.
  const refused = isRefusal(message)
  if (refused) {
    retainRefusedMarker(root, slug)
  } else {
    clearAutoResumeMarker(root, slug)
  }
  let cause: string
  if (refused) {
    cause = asRefusal(message)
  } else {
    cause = message
  }
  const attempts = readAutoResumeMarker(root, slug)?.attempts
  let choice: string
  if (refused) {
    choice = retainedResumeAdvice(toolCalling, checkpoint.planDir, attempts)
  } else {
    choice = clearedResumeAdvice(toolCalling, checkpoint.planDir)
  }
  await noticeResumeNotStarted({ api, gaveUp, log, checkpoint, slug, toolCalling }, cause, choice)
  return "refused"
}

/**
 * Admit a resumed factory run and deliver its final report to the invoking
 * conversation. A refusal keeps the marker for a later load, spending one
 * reload attempt, and tells the conversation; a stop during preflight clears
 * it; an unload during admission abandons the attempt and keeps the marker (a
 * run admitted mid-unload is aborted with a fresh marker instead).
 */
async function startResumedRun(
  input: ResumeInput,
  checkpoint: ResumableCheckpoint,
  prior: AutoResumeMarker,
): Promise<Extract<ResumeOutcome, "started" | "refused" | "abandoned">> {
  const { api, log, root, slug, toolCalling, onTaskStage } = input
  const { attempts: priorAttempts, auto, repairBudget } = prior
  const { [INVOKING_SESSION_ID_KEY]: invokingSessionId } = checkpoint
  const hosted = { api, log, root, toolCalling, onTaskStage, unattended: true }
  await announceResume(api, invokingSessionId, slug)
  const dependencies = await runDependencies(
    { ...hosted, [INVOKING_SESSION_ID_KEY]: invokingSessionId },
    checkpoint.planDir,
  )
  if (checkpoint.phase === "failed") {
    return resumeFailedRepair(input, checkpoint, dependencies, prior)
  }
  const admission = await admitBackgroundRun({
    lifetime: input.lifetime,
    modelExists: input.modelExists,
    priorAttempts,
    dependencies,
    auto,
    repairBudget,
  })
  if (admission.kind === "failed") {
    throw admission.error
  }
  if (admission.kind === "cancelled") {
    // A run admitted as the unload landed is tracked and aborted with a fresh
    // marker; its interruption notice, or its final report when no resume is
    // pending, still reaches the conversation. Without an outcome nothing ran.
    if (admission.outcome) {
      deliverResumedReport(input, dependencies, admission.outcome, prior)
    }
    return "abandoned"
  }
  if (admission.kind === "refused" && admission.repairable) {
    clearAutoResumeMarker(root, slug)
    const ending = repairRefusedAdmission(
      dependencies,
      admission.message,
      { ...input, ...autoModeField(auto), repairBudget },
      priorAttempts,
    )
    continueAutoModeIfNeeded(input, dependencies, ending, auto)
    return "started"
  }
  if (admission.kind === "refused") {
    return handleRefusedResume(input, checkpoint, admission.message)
  }
  // The factory cleared the marker on admission; the run carries the spent reload budget.
  deliverResumedReport(input, dependencies, admission.outcome, prior)
  return "started"
}

export { declineStoppedResume, resumeReleasedRun }
