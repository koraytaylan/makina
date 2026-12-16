/**
 * `/makina-watch` on both hosts: bare, it starts the watch and answers one line saying what it will
 * do with the current settings; `stop` ends it; `status` describes it. Each form answers plain text,
 * and a refusal says why and what to do.
 */
import {
  STOP_COMMAND_NAME,
  WATCH_ARGUMENT_HINT,
  WATCH_COMMAND_TEXT,
  WATCH_STATUS_ARGUMENT,
  WATCH_STOP_ARGUMENT,
} from "./commandText.ts"
import { loadFactoryConfig } from "./config.ts"
import { unverifiedModeText } from "./controlLockState.ts"
import { errorMessage, refusalReason } from "./errorMessage.ts"
import {
  isLegacyScopedWatch,
  liveModes,
  readWatchRecord,
  registeredWatchOf,
  removeWatchRecord,
  requestWatchStop,
  underWatchGuard,
  unverifiedWatchText,
} from "./modeControl.ts"
import { commandArgument, watchCommandPrefixPattern } from "./patterns.ts"
import type { MakinaCommand, MakinaToolResult } from "./pluginContract.ts"
import { notifier } from "./sessionActivity.ts"
import { sessionCheckoutRoot } from "./sessions.ts"
import { sourceSelection } from "./sourceSelection.ts"
import type { FactoryConfig } from "./types.ts"
import { beginWatch, type WatchWorkflows, watchPorts } from "./watch.ts"
import { WATCH_NAME } from "./watchSession.ts"
import { watchStatusText } from "./watchStatus.ts"

/** What one `/makina-watch` asks for. */
type WatchAction = "start" | "stop" | "status"

/** One `/makina-watch` request: the conversation, its checkout and the argument text. */
interface WatchRequest {
  readonly sessionId: string
  readonly root: string
  readonly argument: string
}

/** The action an argument asks for, or undefined for an argument the command does not take. */
function watchAction(argument: string): WatchAction | undefined {
  const word = argument.trim().toLowerCase()
  if (word === "") {
    return "start"
  }
  if (word === WATCH_STOP_ARGUMENT) {
    return "stop"
  }
  if (word === WATCH_STATUS_ARGUMENT) {
    return "status"
  }
  return undefined
}

/** The usage line of `/makina-watch`. */
const WATCH_USAGE = `Usage: /${WATCH_COMMAND_TEXT.name} ${WATCH_ARGUMENT_HINT}`

function refused(reason: string): MakinaToolResult {
  return { content: `${WATCH_NAME} refused: ${reason}`, failed: true }
}

/** Where the work comes from, as the start line says it, naming the selection in force. */
function sourceText(config: FactoryConfig): string {
  const { source } = config
  if (source === undefined) {
    return `it implements ${sourceSelection(config)}`
  }
  let approval = "a person approves each read item with /makina-approve"
  if (source.approve === "automatic") {
    approval = "work on each starts with no approval"
  }
  return `it takes ${sourceSelection(config)}, reads each with its sub-items and adds what each needs as a comment (${approval}), and implements them`
}

/** How a finished plan is delivered, as the start line says it. */
function deliveryText(config: FactoryConfig): string {
  const { delivery } = config
  if (delivery === undefined) {
    return `lands each finished plan on ${config.baseBranch}`
  }
  return `delivers each finished plan as a request on the remote "${delivery.remote}" and follows it to its merge, one at a time`
}

/** The line a started watch answers with: where its work comes from, how it is delivered and how it ends. */
function startedText(config: FactoryConfig): string {
  return `${WATCH_NAME} started: ${sourceText(config)}, ${deliveryText(config)}, and looks for work every ${config.watchPollSeconds} s until /${WATCH_COMMAND_TEXT.name} ${WATCH_STOP_ARGUMENT} or /${STOP_COMMAND_NAME} ends it.`
}

/** Where the running watch reports, as the asking conversation reads it. */
async function runningWhere(request: WatchRequest): Promise<string> {
  try {
    if ((await readWatchRecord(request.root))?.sessionId === request.sessionId) {
      return "in this conversation"
    }
    return "in another conversation"
  } catch (error) {
    return `(its record cannot be read: ${errorMessage(error)})`
  }
}

/**
 * Why a start is refused while a mode of the repository runs, or undefined when none does. A mode
 * whose lock cannot be verified is refused with that cause, never as a mode that runs.
 */
async function liveModeRefusal(request: WatchRequest): Promise<string | undefined> {
  const live = await liveModes(request.root)
  const watch = live.find((mode) => mode.kind === "watch")
  if (watch !== undefined) {
    return (
      unverifiedWatchText(watch.lockError) ??
      `a watch is already running for this repository ${await runningWhere(request)}; /${WATCH_COMMAND_TEXT.name} ${WATCH_STATUS_ARGUMENT} shows what it is doing and /${WATCH_COMMAND_TEXT.name} ${WATCH_STOP_ARGUMENT} ends it`
    )
  }
  const autoModes = live.filter((mode) => mode.kind === "auto")
  const auto = autoModes.find((mode) => mode.lockError === undefined) ?? autoModes[0]
  if (auto !== undefined) {
    return (
      unverifiedModeText("auto", auto.lockError) ??
      `auto mode is running for this repository, and both would start the same plans; let it finish or end it with /${STOP_COMMAND_NAME}, then run /${WATCH_COMMAND_TEXT.name} again`
    )
  }
  return undefined
}

/** Start the watch: refused while settings do not parse or a mode of the repository runs. */
async function startWatchCommand(
  workflows: WatchWorkflows,
  request: WatchRequest,
): Promise<MakinaToolResult> {
  let config: FactoryConfig
  try {
    config = await loadFactoryConfig(request.root)
  } catch (error) {
    return refused(
      `the factory settings cannot be read: ${errorMessage(error)}; fix them, then run /${WATCH_COMMAND_TEXT.name} again`,
    )
  }
  const live = await liveModeRefusal(request)
  if (live !== undefined) {
    return refused(live)
  }
  const { sessionId, root } = request
  try {
    await beginWatch(
      {
        log: workflows.log,
        lifetime: workflows.lifetime,
        notify: notifier(workflows.api, sessionId),
        ports: watchPorts(workflows, { sessionId, root }),
      },
      { sessionId, root, startedAt: Date.now() },
      config,
    )
  } catch (error) {
    return refused(refusalReason(errorMessage(error)))
  }
  return { content: startedText(config), started: true }
}

/** What a requested stop of the watch answers: the cause first when its lock could not be verified. */
function stopRequestedText(lockError: string | undefined): string {
  const unverified = unverifiedWatchText(lockError)
  if (unverified === undefined) {
    return "Stop requested for the watch: it ends at once and stops the run it started; landed work is preserved."
  }
  return `${WATCH_NAME}: ${unverified}. A stop was requested in case one runs: a running watch ends at once and stops the run it started; landed work is preserved.`
}

/**
 * Stop the watch. A watch whose lock cannot be verified is stopped in case it runs, and the answer
 * names the cause. With none running, remove the saved record while the repository's guard keeps
 * a start from registering between the live check and the removal.
 */
async function stopWatchCommand(root: string, repository: string): Promise<MakinaToolResult> {
  const registered = await registeredWatchOf(root, repository)
  if (registered !== undefined) {
    try {
      await requestWatchStop(root)
      return { content: stopRequestedText(registered.lockError) }
    } catch (error) {
      if ((await registeredWatchOf(root, repository)) !== undefined) {
        return { content: `${WATCH_NAME} stop failed: ${errorMessage(error)}`, failed: true }
      }
    }
  }
  let damaged: string | undefined
  let record: Awaited<ReturnType<typeof readWatchRecord>>
  try {
    record = await readWatchRecord(root, repository)
  } catch (error) {
    damaged = errorMessage(error)
  }
  if (record === undefined && damaged === undefined) {
    return { content: "No watch is running for this repository." }
  }
  await removeWatchRecord(root, repository)
  if (damaged !== undefined) {
    return {
      content: `No watch is running for this repository; its damaged record was removed, so no watch resumes at the next plugin load (${damaged}).`,
    }
  }
  if (record !== undefined && isLegacyScopedWatch(record)) {
    return {
      content:
        "No watch is running for this repository; the saved record with no verified tracker was removed.",
    }
  }
  return {
    content:
      "No watch is running for this repository; the watch that would have resumed at the next plugin load is turned off and will not resume.",
  }
}

/** Answer one `/makina-watch` request. */
async function watchCommand(
  workflows: WatchWorkflows,
  request: WatchRequest,
): Promise<MakinaToolResult> {
  const action = watchAction(request.argument)
  if (action === "start") {
    return startWatchCommand(workflows, request)
  }
  if (action === "stop") {
    return underWatchGuard(request.root, (repository) => stopWatchCommand(request.root, repository))
  }
  if (action === "status") {
    return { content: await watchStatusText(request.root, request.sessionId) }
  }
  return refused(`unexpected argument; ${WATCH_USAGE}`)
}

/** The core's `/makina-watch` command, which answers in the invoking conversation without a model turn. */
function watchCommandDefinition(workflows: WatchWorkflows): MakinaCommand {
  return {
    ...WATCH_COMMAND_TEXT,
    execute: async (input) => {
      const notify = notifier(workflows.api, input.sessionID)
      let answer: string
      try {
        const root = await sessionCheckoutRoot(
          workflows.api,
          input.sessionID,
          workflows.lifetime.signal,
        )
        const argument = commandArgument(input.prompt.text, watchCommandPrefixPattern)
        answer = (await watchCommand(workflows, { sessionId: input.sessionID, root, argument }))
          .content
      } catch (error) {
        answer = `${WATCH_NAME} refused: ${refusalReason(errorMessage(error))}`
      }
      await notify.notice(answer)
    },
  }
}

export type { WatchAction, WatchRequest }
export { startedText, watchAction, watchCommand, watchCommandDefinition }
