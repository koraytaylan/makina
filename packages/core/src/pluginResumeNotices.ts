/** The notices and advice an auto-resume that did not start gives the invoking conversation. */
import { loadCheckpoint } from "./checkpoint.ts"
import type { Checkpoint } from "./checkpointTypes.ts"
import { PRODUCT_NAME } from "./commandText.ts"
import { errorMessage } from "./errorMessage.ts"
import { implementInvocation } from "./permissions.ts"
import {
  type Log,
  MAX_AUTO_RESUME_ATTEMPTS,
  type ResumableCheckpoint,
  type ResumeInput,
} from "./pluginContract.ts"
import { reportingCheckpoint } from "./pluginResumeInput.ts"
import { notifier } from "./sessionActivity.ts"
import type { SessionApi } from "./sessions.ts"
import type { ToolCalling } from "./types.ts"

/**
 * Keep a marker whose run lock never released and tell the invoking
 * conversation, since the log is silent. The checkpoint may still be the
 * predecessor's running one, so it names the conversation only when it records
 * one; an ownerless checkpoint leaves no notice. An unreadable checkpoint is
 * logged with its cause, and the marker is kept either way.
 */
async function noticeResumeHeld(input: ResumeInput, message: string): Promise<void> {
  const { log, root, slug } = input
  const cause = `deferred because the run lock is still held (${message})`
  let saved: Checkpoint | undefined
  try {
    saved = await loadCheckpoint(root, slug)
  } catch (error) {
    log(
      `makina auto-resume for ${slug} ${cause}; its checkpoint could not be read: ${errorMessage(error)}; the next host reload retries it`,
    )
    return
  }
  if (!saved?.invokingSessionID) {
    log(`makina auto-resume for ${slug} ${cause}; the next host reload retries it`)
    return
  }
  const checkpoint = await reportingCheckpoint(input, saved as ResumableCheckpoint)
  await noticeResumeNotStarted(
    { ...input, checkpoint },
    cause,
    heldResumeAdvice(input.toolCalling, checkpoint.planDir),
  )
}

/**
 * Advice for a resume deferred by a held run lock: the marker survives, so the
 * next reload retries automatically, but a reload may never come and the lock
 * was only observed held during the bounded wait, so the manual route is
 * offered conditionally on the lock's release rather than as an instruction now.
 */
function heldResumeAdvice(toolCalling: ToolCalling, planDir: string): string {
  return `The saved run and its automatic resume are preserved; the next host reload retries it, or once the lock is released you can resume it manually with ${implementInvocation(toolCalling, planDir)}.`
}

/** Advice for a refused resume whose marker is kept: the next load retries it, or the user can start it now. */
function retainedResumeAdvice(
  toolCalling: ToolCalling,
  planDir: string,
  attempts: number | undefined,
): string {
  let spent: string
  if (attempts === undefined) {
    spent = ""
  } else {
    spent = ` (${attempts} of ${MAX_AUTO_RESUME_ATTEMPTS} reload attempts used)`
  }
  return `The saved run and its automatic resume are kept${spent}: the next ${PRODUCT_NAME} load of this repository retries it once the cause above is fixed; to start it now, run ${implementInvocation(toolCalling, planDir)}.`
}

/** Advice for an auto-resume that cleared its marker: only a manual start resumes the run. */
function clearedResumeAdvice(toolCalling: ToolCalling, planDir: string): string {
  return `The saved run is preserved; resume it manually with ${implementInvocation(toolCalling, planDir)}.`
}

/**
 * Tell the interrupted run's invoking conversation that the host did not
 * resume it, naming the actual cause; delivery failure never escapes auto-resume.
 * The advice defaults to the manual route, which is the only one left once the
 * caller cleared the resume marker.
 */
async function noticeResumeNotStarted(
  target: {
    api: SessionApi
    log: Log
    checkpoint: ResumableCheckpoint
    slug: string
    toolCalling: ToolCalling
  },
  cause: string,
  advice = clearedResumeAdvice(target.toolCalling, target.checkpoint.planDir),
): Promise<void> {
  const { api, log, checkpoint, slug } = target
  log(`makina auto-resume for ${slug} ${cause}`)
  await notifier(api, checkpoint.invokingSessionID)
    .report(
      `Makina did not auto-resume ${checkpoint.planDir} after a host plugin reload; auto-resume ${cause}. ${advice}`,
    )
    .catch((error) => log(`makina auto-resume notice failed: ${errorMessage(error)}`))
}

export {
  clearedResumeAdvice,
  heldResumeAdvice,
  noticeResumeHeld,
  noticeResumeNotStarted,
  retainedResumeAdvice,
}
