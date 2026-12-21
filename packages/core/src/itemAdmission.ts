/**
 * What comes before the watch of one item: whether it may start, asked of the other modes and of the
 * tracker, and the reading itself on the Now view, where nothing else shows it until the watch of
 * the item is registered.
 */
import { STOP_COMMAND_NAME } from "./commandText.ts"
import { applyFactoryConfig } from "./config.ts"
import { unverifiedModeText } from "./controlLockState.ts"
import { errorMessage, refusalReason } from "./errorMessage.ts"
import { readIntakeRecord } from "./intakeRecord.ts"
import { completionWarning, TRACKER_STATE_UNCHANGED } from "./intakeText.ts"
import { liveModes } from "./modeControl.ts"
import { type Operation, startOperation } from "./operation.ts"
import { type ResolvedTracker, resolveTracker } from "./services.ts"
import { notifier } from "./sessionActivity.ts"
import { sourceSelection } from "./sourceSelection.ts"
import type { FactoryConfig } from "./types.ts"
import { beginWatch, type WatchWorkflows, watchPorts } from "./watch.ts"

/** One `/makina-implement <item>`: the conversation, its checkout and the key or number it was given. */
interface ItemRequest {
  readonly sessionId: string
  readonly root: string
  readonly item: string
  readonly tracker?: string
}

/** The tracker that admitted an open or previously taken item, or the reason it cannot start. */
async function admitItem(
  signal: AbortSignal,
  request: ItemRequest,
  config: FactoryConfig,
): Promise<ResolvedTracker | string> {
  const { root, item } = request
  const { source } = config
  if (source === undefined) {
    return "factory.toml sets no tracker as the source of work"
  }
  const tracker = await resolveTracker({ root, config }, source)
  if (request.tracker !== undefined && tracker.target.tracker !== request.tracker) {
    return `the tracker changed since item ${item} was shown. Refresh the dashboard and select the item again.`
  }
  applyFactoryConfig(config)
  const record = await readIntakeRecord(root, tracker.target, item)
  const warning = completionWarning(record?.completionDelivery)
  let suffix = ""
  if (warning) {
    suffix = `.${warning}`
  }
  if (record?.state === "completed") {
    return `item ${item} is already complete. ${TRACKER_STATE_UNCHANGED}${suffix}`
  }
  if (record?.state === "done") {
    // Older Jira and Azure records used done even when they skipped the transition.
    if (record.source === "jira" || record.source === "azure") {
      return `item ${item} is already complete${suffix}`
    }
    return `item ${item} is already complete and closed${suffix}`
  }
  if (record !== undefined && record.state !== "deferred") {
    return tracker
  }
  const adapter = await tracker.connect()
  const items = await adapter.items(signal, { includeParts: false, only: item })
  if (items.some((candidate) => candidate.key === item)) {
    return tracker
  }
  return `${item} is not an open item of ${adapter.name} that [source] selects (${sourceSelection(config)}); it must be open and meet those conditions, so that what its author wrote can be trusted as work`
}

/** A live mode as a refusal names it. */
function modeDescription(kind: "auto" | "watch"): string {
  if (kind === "watch") {
    return "a watch"
  }
  return "auto mode"
}

/**
 * The refusal of a start while another mode of the repository runs, or undefined when none does. A
 * mode whose lock cannot be verified is refused with that cause, never as a mode that runs.
 */
async function modeRefusal(root: string): Promise<string | undefined> {
  const live = await liveModes(root)
  if (live.length === 0) {
    return undefined
  }
  const unverified = live.find((mode) => mode.lockError !== undefined)
  if (unverified !== undefined) {
    return unverifiedModeText(unverified.kind, unverified.lockError)
  }
  const kinds = live.map((mode) => modeDescription(mode.kind))
  return `${kinds.join(" and ")} already runs for this repository and would start the same plans; let it finish or end it with /${STOP_COMMAND_NAME}, then run the command again`
}

/**
 * Put the reading of an item on the Now view: nothing else shows it until the watch of the item is
 * registered. Nothing when it cannot be shown, which never holds the start back.
 */
async function showReading(
  workflows: WatchWorkflows,
  { root, item }: ItemRequest,
): Promise<Operation | undefined> {
  try {
    return await startOperation(
      root,
      {
        name: "Item start",
        running: "Reading the item",
        title: `Item ${item}`,
        note: "Reading it from the tracker before makina starts it.",
        retry: { kind: "start", label: "try again", target: item },
      },
      workflows.log,
    )
  } catch (error) {
    workflows.log(`could not show the start of item ${item}: ${errorMessage(error)}`)
    return undefined
  }
}

/**
 * Admit the item and begin its watch, under the person's stop of the reading. Answers why it did not
 * begin, or nothing once it has.
 */
async function beginItem(
  workflows: WatchWorkflows,
  request: ItemRequest,
  config: FactoryConfig,
  stopped: AbortSignal | undefined,
): Promise<string | undefined> {
  const { sessionId, root, item } = request
  let { signal } = workflows.lifetime
  if (stopped !== undefined) {
    signal = AbortSignal.any([signal, stopped])
  }
  try {
    const cannot = await modeRefusal(root)
    if (cannot !== undefined) {
      return cannot
    }
    const tracker = await admitItem(signal, request, config)
    if (typeof tracker === "string") {
      return tracker
    }
    signal.throwIfAborted()
    await beginWatch(
      {
        log: workflows.log,
        lifetime: workflows.lifetime,
        notify: notifier(workflows.api, sessionId),
        ports: watchPorts(workflows, { sessionId, root }),
        retryClose: "now",
      },
      { sessionId, root, startedAt: Date.now(), item, tracker: tracker.target.tracker },
      config,
    )
  } catch (error) {
    return refusalReason(errorMessage(error))
  }
}

export type { ItemRequest }
export { beginItem, showReading }
