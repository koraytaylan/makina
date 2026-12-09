/** Which plugin instance hosts a marked run's resume, and which conversation the resumed run reports to. */
import { loadCheckpoint } from "./checkpoint.ts"
import { errorMessage, refusalOf } from "./errorMessage.ts"
import { tryRepositoryRoot } from "./gitRepository.ts"
import { canonicalDirectory, type ResumableCheckpoint, type ResumeInput } from "./pluginContract.ts"
import { isInvalidCheckpoint } from "./pluginResumeState.ts"
import { isSessionLostError } from "./sessionFailure.ts"
import { sessionLocation } from "./sessions.ts"

/**
 * Whether this plugin instance adopts a marked run. A host may unload an idle
 * instance location, so an instance for any other location (such as a task
 * worktree, removed once its task lands) would host the run only until its own
 * location is unloaded and unload it again. Only the invoking session's
 * location adopts the run; when that session was deleted, the checkout root's
 * work tree does, from its root or any subdirectory of it. A malformed checkpoint
 * is likewise judged there; any other failure to read the checkpoint or the
 * session's location rejects, so the marker is kept.
 */
async function hostsResume(input: ResumeInput): Promise<boolean> {
  const { api, log, root, slug } = input
  const directory = await canonicalDirectory(input.directory)
  const invoking = await loadCheckpoint(root, slug).then(
    (checkpoint) => checkpoint?.invokingSessionID,
    (error: unknown) => {
      // A malformed checkpoint is judged by the resume path, which clears its marker; any other
      // read failure is not a missing record, so it propagates and the marker is kept.
      if (!isInvalidCheckpoint(error)) {
        throw error
      }
    },
  )
  if (!invoking) {
    return isRootWorkTreeLocation(directory, root)
  }
  try {
    const location = await sessionLocation(api, invoking, input.lifetime.signal)
    return directory === (await canonicalDirectory(location))
  } catch (error) {
    if (!isSessionLostError(error)) {
      throw error
    }
    log(
      `makina auto-resume for ${slug} could not read its invoking session: ${errorMessage(error)}`,
    )
    return isRootWorkTreeLocation(directory, root)
  }
}

/**
 * Whether `directory` lies in the checkout root's own work tree, at its root or in a subdirectory.
 * A factory worktree is a separate work tree, so it never does, and a directory outside Git never does.
 */
async function isRootWorkTreeLocation(directory: string, root: string): Promise<boolean> {
  const toplevel = await tryRepositoryRoot(directory)
  return (
    toplevel !== undefined &&
    (await canonicalDirectory(toplevel)) === (await canonicalDirectory(root))
  )
}

/**
 * The checkpoint with its invoking session replaced by this instance's conversation when the saved
 * one was deleted. A saved session that ended, or that belongs to an earlier host session,
 * refuses every notice, so the run's report and notices would never reach the chat. Any other
 * lookup failure is not evidence of a deleted session: it refuses the resume, which keeps the
 * saved session and its marker.
 * @throws {Error} A `refused:` error when the saved session's lookup fails for another reason.
 */
async function reportingCheckpoint(
  input: ResumeInput,
  checkpoint: ResumableCheckpoint,
): Promise<ResumableCheckpoint> {
  const { api, currentSessionId, lifetime, log, slug } = input
  const saved = checkpoint.invokingSessionID
  if (currentSessionId === undefined || saved === currentSessionId) {
    return checkpoint
  }
  try {
    await sessionLocation(api, saved, lifetime.signal)
    return checkpoint
  } catch (error) {
    if (!isSessionLostError(error)) {
      const reason = `cannot read the invoking session ${saved}: ${errorMessage(error)}`
      throw new Error(refusalOf(reason), { cause: error })
    }
    log(
      `makina auto-resume for ${slug} reports to this conversation; its invoking session is unreadable: ${errorMessage(error)}`,
    )
    const reporting: ResumableCheckpoint = { ...checkpoint }
    reporting.invokingSessionID = currentSessionId
    return reporting
  }
}

export { hostsResume, reportingCheckpoint }
