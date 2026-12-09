/**
 * The Claude Code mod's task details for the dashboard pane: the detail tabs the person has open, the
 * active one, and each open task's full log. A log is read page by page on each refresh and held under
 * its digest, so a log that did not change costs one page request per refresh. A log that changed while
 * its pages were read is read again on the next refresh rather than drawn half old and half new.
 */

import { reloadSafeRegistry } from "../../core/src/hostRegistry.ts"
import { forEachSequentially, REPEAT, repeatSequentially } from "../../core/src/sequential.ts"
import type { CommandOutcome } from "./modSupport.ts"
import { PANE_OVERVIEW_TAB } from "./paneDetailView.tsx"
import type { PaneLogLine } from "./paneLog.ts"
import { type PaneLogPage, paneLogRequest, parsePaneLogPage } from "./paneTaskLogModel.ts"

/** The line a task's log shows when Claude Code's engine sends a page that is not one. */
const PANE_LOG_UNREADABLE_TEXT = "Claude Code sent a task log that cannot be read"

/** The line a task's log shows when it changed between the pages that read it. */
const PANE_LOG_CHANGED_TEXT =
  "The task log changed while it was read; it is read again on the next refresh"

/** A task whose detail tab is open: its plan's slug and its id. */
interface PaneTaskRef {
  readonly plan: string
  readonly task: string
}

/** A task's whole log as it was last read whole, under the digest that names it. */
interface HeldLog {
  readonly digest: string
  readonly lines: readonly PaneLogLine[]
}

/**
 * The detail tabs, the active tab and each open task's log: its lines, or the reason it could not be
 * read. `reading` numbers the reads of the open logs, so a read a newer one overtook changes nothing.
 */
interface PaneLogState {
  tabs: PaneTaskRef[]
  active: string
  logs: Map<string, HeldLog | string>
  reading: number
}

/** The key of a task's detail tab, unique per task. */
function paneTaskKey(ref: PaneTaskRef): string {
  return JSON.stringify([ref.plan, ref.task])
}

/**
 * The state the dashboard pane's render hook and its presses share; a reload keeps the tabs open. A
 * state of an earlier shape stays behind under its own name, so this name changes with the shape.
 */
function paneLogState(): PaneLogState {
  return reloadSafeRegistry(
    "claude-pane-task-logs",
    (): PaneLogState => ({ tabs: [], active: PANE_OVERVIEW_TAB, logs: new Map(), reading: 0 }),
  )
}

/** Opens a task's detail tab, or focuses it when it is open already. */
function openTaskDetail(ref: PaneTaskRef): void {
  const state = paneLogState()
  const key = paneTaskKey(ref)
  if (!state.tabs.some((open) => paneTaskKey(open) === key)) {
    state.tabs = [...state.tabs, ref]
  }
  state.active = key
}

/** Closes a detail tab and drops its log; closing the active one focuses the run tab. */
function closeTaskDetail(key: string): void {
  const state = paneLogState()
  state.tabs = state.tabs.filter((open) => paneTaskKey(open) !== key)
  state.logs.delete(key)
  if (state.active === key) {
    state.active = PANE_OVERVIEW_TAB
  }
}

/** Focuses a tab: the run tab, or an open detail. */
function selectPaneTab(key: string): void {
  paneLogState().active = key
}

/** Reads one page of a task's log, or says why it could not be read. */
async function readPage(
  request: (args: string) => Promise<CommandOutcome>,
  ref: PaneTaskRef,
  start: number,
): Promise<PaneLogPage | string> {
  const outcome = await request(paneLogRequest({ ...ref, start }))
  if (!outcome.ok) {
    return outcome.text
  }
  const page = parsePaneLogPage(outcome.text)
  if (page === undefined || page.start !== start) {
    return PANE_LOG_UNREADABLE_TEXT
  }
  return page
}

/**
 * A task's whole log, read page after page from the first line. A page that names another digest means
 * the log changed under the read, so the read stops with that text and the next refresh reads it again.
 * An unchanged log keeps the lines `held` holds.
 */
async function readTaskLog(
  request: (args: string) => Promise<CommandOutcome>,
  ref: PaneTaskRef,
  held: HeldLog | string | undefined,
): Promise<HeldLog | string> {
  const first = await readPage(request, ref, 0)
  if (typeof first === "string") {
    return first
  }
  if (
    typeof held === "object" &&
    held.digest === first.digest &&
    held.lines.length === first.total
  ) {
    return held
  }
  const lines = [...first.lines]
  return repeatSequentially(async () => {
    if (lines.length >= first.total) {
      return { digest: first.digest, lines }
    }
    const page = await readPage(request, ref, lines.length)
    if (typeof page === "string") {
      return page
    }
    if (page.digest !== first.digest || page.lines.length === 0) {
      return PANE_LOG_CHANGED_TEXT
    }
    lines.push(...page.lines)
    return REPEAT
  })
}

/**
 * Reads every open detail tab's log. A tab closed while its log was read keeps no log, a read a newer
 * one overtook keeps nothing, and a failed read is held as its text, so the pane shows the failure
 * beside the tab rather than a stale log.
 */
async function readOpenTaskLogs(request: (args: string) => Promise<CommandOutcome>): Promise<void> {
  const state = paneLogState()
  state.reading += 1
  const { reading } = state
  await forEachSequentially(state.tabs, async (ref) => {
    const key = paneTaskKey(ref)
    const read = await readTaskLog(request, ref, state.logs.get(key))
    if (state.reading === reading && state.tabs.some((open) => paneTaskKey(open) === key)) {
      state.logs.set(key, read)
    }
  })
}

export type { HeldLog, PaneLogState, PaneTaskRef }
export {
  closeTaskDetail,
  openTaskDetail,
  PANE_LOG_CHANGED_TEXT,
  paneLogState,
  paneTaskKey,
  readOpenTaskLogs,
  selectPaneTab,
}
