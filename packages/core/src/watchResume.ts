/**
 * The watch's restart: a plugin load that finds the record of a watch that is on, with no live
 * watch and no stop asked, resumes it in the conversation the record names, after the startup
 * auto-resume pass was started, so its first pass waits for the runs that pass adopts. Only the
 * instance loaded at that conversation's location resumes it, and only while the saved record
 * still agrees when the watch registers. Nothing here fails the load: a damaged record or a
 * conversation that cannot be read is logged, and the record is kept.
 */
import { IMPLEMENT_COMMAND_NAME } from "./commandText.ts"
import { loadFactoryConfig, parseFactoryConfig } from "./config.ts"
import { errorMessage, isRefusal } from "./errorMessage.ts"
import { owningCheckoutRoot, tryRepositoryRoot } from "./gitRepository.ts"
import { isLegacyScopedWatch, resumableWatch, type WatchRecord } from "./modeControl.ts"
import type { OperationRetry } from "./operationShape.ts"
import { canonicalDirectory, type Log } from "./pluginContract.ts"
import { notifier } from "./sessionActivity.ts"
import { sessionLocation } from "./sessions.ts"
import type { FactoryConfig } from "./types.ts"
import { beginWatch, type WatchWorkflows, watchPorts } from "./watch.ts"
import { runName, WATCH_NAME } from "./watchNames.ts"
import { keepWatchEnd } from "./watchOutcome.ts"
import { say } from "./watchSession.ts"

/** Keep on the view of `root` why the watch that was on did not resume, and what starts it again. */
function keepNotResumed(
  root: string,
  item: string | undefined,
  why: string,
  log: Log,
): Promise<void> {
  let retry: OperationRetry = { kind: "watch", label: "start the watch again", target: "watch" }
  if (item !== undefined) {
    retry = { kind: "start", label: "run it again", target: item }
  }
  return keepWatchEnd(
    root,
    item,
    { state: "action", cause: why, summary: `It was not resumed: ${why}`, retry },
    log,
  )
}

/** The record of the watch this instance resumes, or undefined when it resumes none. */
async function watchToResume(
  workflows: WatchWorkflows,
  directory: string,
): Promise<WatchRecord | undefined> {
  const { api, log, lifetime } = workflows
  let root: string
  try {
    root = await owningCheckoutRoot(directory)
  } catch (error) {
    // Git's own failure outside a work tree is the expected skip, so it logs only inside one.
    if (!isRefusal(errorMessage(error)) && (await tryRepositoryRoot(directory)) !== undefined) {
      log(`${WATCH_NAME} was not looked for in ${directory}: ${errorMessage(error)}`)
    }
    return undefined
  }
  const record = await resumableWatch(root)
  if (record === undefined) {
    return undefined
  }
  let location: string
  try {
    location = await sessionLocation(api, record.sessionId, lifetime.signal)
  } catch (error) {
    log(
      `${WATCH_NAME} of ${root} was not resumed: its conversation ${record.sessionId} cannot be read (${errorMessage(error)}); the record is kept for a later load`,
    )
    await keepNotResumed(
      root,
      record.item,
      `its conversation cannot be read (${errorMessage(error)}).`,
      log,
    )
    return undefined
  }
  if ((await canonicalDirectory(location)) !== (await canonicalDirectory(directory))) {
    return undefined
  }
  return record
}

/** The settings the resumed watch starts with; settings that cannot be read are its first pass's wait. */
async function startingSettings(root: string, log: Log): Promise<FactoryConfig> {
  try {
    return await loadFactoryConfig(root)
  } catch (error) {
    log(`${WATCH_NAME} resumes with default settings until its own: ${errorMessage(error)}`)
    return parseFactoryConfig("")
  }
}

/** Resume the watch this instance's location hosts, if any; every failure is logged, never thrown. */
async function resumeWatchAtLoad(workflows: WatchWorkflows, directory: string): Promise<void> {
  const { log } = workflows
  let resuming: WatchRecord | undefined
  try {
    const record = await watchToResume(workflows, directory)
    if (record === undefined) {
      return
    }
    resuming = record
    const { root, sessionId, item } = record
    const notify = notifier(workflows.api, sessionId)
    if (isLegacyScopedWatch(record)) {
      await say(
        { log, notify },
        `${runName(record.item)} was not resumed: its saved record has no verified tracker. Verify the original tracker in the settings, then run /${IMPLEMENT_COMMAND_NAME} ${record.item} again.`,
      )
      await keepNotResumed(
        root,
        item,
        "its saved record has no verified tracker. Verify the tracker in the settings.",
        log,
      )
      return
    }
    const started = await beginWatch(
      {
        log,
        lifetime: workflows.lifetime,
        notify,
        ports: watchPorts(workflows, { sessionId, root }),
      },
      record,
      await startingSettings(root, log),
      "resume",
    )
    if (!started) {
      return
    }
    await say(
      { log, notify },
      `${runName(item)} resumed after a host plugin reload; it first waits for the runs this load resumes.`,
    )
  } catch (error) {
    log(`${WATCH_NAME} was not resumed: ${errorMessage(error)}`)
    if (resuming !== undefined) {
      await keepNotResumed(resuming.root, resuming.item, errorMessage(error), log)
    }
  }
}

export { resumeWatchAtLoad }
