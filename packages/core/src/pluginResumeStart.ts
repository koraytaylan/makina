/** Judging and admitting a marked run once no live run lock guards its checkpoint. */

import {
  type AutoResumeMarker,
  autoModeField,
  clearAutoResumeMarker,
  readAutoResumeMarker,
} from "./backgroundRun.ts"
import { stopRequested } from "./checkpointStop.ts"
import { asRefusal } from "./errorMessage.ts"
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
} from "./pluginContract.ts"
import { reportingCheckpoint } from "./pluginResumeInput.ts"
import {
  clearedResumeAdvice,
  noticeResumeNotStarted,
  retainedResumeAdvice,
} from "./pluginResumeNotices.ts"
import {
  failedRunReport,
  isRetainableRefusal,
  resumableCheckpoint,
  retainRefusedMarker,
} from "./pluginResumeState.ts"
import { deliverRunReport } from "./pluginRunReport.ts"
import { roleMilestone } from "./sessionActivity.ts"
import type { SessionApi } from "./sessions.ts"

/**
 * Judge and start a marked run once no live lock guards its checkpoint: a
 * checkpoint that a host unload did not stop clears the marker, a kill-switch
 * marker left by a stop requested while the unloaded predecessor drained clears
 * it and tells the conversation, an exhausted reload budget does the same, and
 * otherwise the run is admitted with the attempts its freshly read marker records.
 */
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

async function resumeReleasedRun(input: ResumeInput, loaded: LoadedResume): Promise<ResumeOutcome> {
  const { root, slug } = input
  const saved = await resumableCheckpoint(root, slug)
  const checkpoint = saved && (await reportingCheckpoint(input, saved))
  loaded.checkpoint = checkpoint
  if (!checkpoint) {
    clearAutoResumeMarker(root, slug)
    return "not-resumable"
  }
  // The predecessor's acquireLock cleared older markers and its stop monitor was
  // already stopping for the unload, so a present marker is a user or dashboard
  // stop that its checkpoint could not record; the next acquireLock clears it.
  if (await stopRequested(root, slug)) {
    clearAutoResumeMarker(root, slug)
    await noticeResumeNotStarted(
      { ...input, checkpoint },
      "skipped because a stop was requested while the unloaded run was stopping",
    )
    return "skipped"
  }
  const marker = readAutoResumeMarker(root, slug)
  if (!marker) {
    return "abandoned"
  }
  if (marker.attempts >= MAX_AUTO_RESUME_ATTEMPTS) {
    clearAutoResumeMarker(root, slug)
    await noticeResumeNotStarted(
      { ...input, checkpoint },
      `skipped after ${marker.attempts} host reload attempts`,
    )
    return "skipped"
  }
  return startResumedRun(input, checkpoint, marker)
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
  prior: Pick<AutoResumeMarker, "attempts" | "auto">,
): void {
  const supervision = { ...input, ...autoModeField(prior.auto) }
  const ending = deliverRunReport(dependencies, outcome, supervision, prior.attempts)
  if (prior.auto) {
    startAutoModeInBackground(
      input,
      {
        sessionId: dependencies[INVOKING_SESSION_ID_KEY],
        root: input.root,
        planFilter: dependencies.config.planFilter,
      },
      { slug: input.slug, ending },
    )
  }
}

/** An unload interrupted this failed run's automatic repair: continue the repair, not the run. */
function resumeFailedRepair(
  input: ResumeInput,
  checkpoint: ResumableCheckpoint,
  dependencies: RunDependencies,
  prior: Pick<AutoResumeMarker, "attempts" | "auto">,
): "started" {
  clearAutoResumeMarker(input.root, input.slug)
  deliverResumedReport(input, dependencies, Promise.resolve(failedRunReport(checkpoint)), prior)
  return "started"
}

/**
 * Admit a resumed factory run and deliver its final report to the invoking
 * conversation. A refusal clears the marker and tells the conversation; an
 * unload during admission abandons the attempt and keeps the marker (a run
 * admitted mid-unload is aborted with a fresh marker instead).
 */
async function startResumedRun(
  input: ResumeInput,
  checkpoint: ResumableCheckpoint,
  prior: Pick<AutoResumeMarker, "attempts" | "auto">,
): Promise<Extract<ResumeOutcome, "started" | "refused" | "abandoned">> {
  const { api, log, root, slug, toolCalling, onTaskStage } = input
  const { attempts: priorAttempts, auto } = prior
  const { [INVOKING_SESSION_ID_KEY]: invokingSessionId } = checkpoint
  const hosted = { api, log, root, toolCalling, onTaskStage }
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
    repairRefusedAdmission(dependencies, admission.message, input, priorAttempts)
    return "started"
  }
  if (admission.kind === "refused") {
    // A kill-switch stop during preflight returns like a refusal but is labelled as the stop it is.
    const refused = isRetainableRefusal(admission.message)
    if (refused) {
      retainRefusedMarker(root, slug)
    } else {
      clearAutoResumeMarker(root, slug)
    }
    let cause: string
    if (refused) {
      cause = asRefusal(admission.message)
    } else {
      cause = admission.message
    }
    const attempts = readAutoResumeMarker(root, slug)?.attempts
    let choice: string
    if (refused) {
      choice = retainedResumeAdvice(toolCalling, checkpoint.planDir, attempts)
    } else {
      choice = clearedResumeAdvice(toolCalling, checkpoint.planDir)
    }
    await noticeResumeNotStarted({ api, log, checkpoint, slug, toolCalling }, cause, choice)
    return "refused"
  }
  // The factory cleared the marker on admission; the run carries the spent reload budget.
  deliverResumedReport(input, dependencies, admission.outcome, prior)
  return "started"
}

export { resumeReleasedRun }
