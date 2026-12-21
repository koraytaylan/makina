/**
 * The Claude Code mod's detail tabs for the dashboard pane: the tabs the person has open, the active one,
 * each open task's full log and each open plan's documents. A log or a plan's documents are read page by
 * page on each refresh and held under their digest, so one that did not change costs one page request
 * per refresh. One that changed while its pages were read is read again on the next refresh rather than
 * drawn half old and half new.
 */

import { plainCauseText } from "../../core/src/errorMessage.ts"
import { reloadSafeRegistry } from "../../core/src/hostRegistry.ts"
import { forEachSequentially } from "../../core/src/sequential.ts"
import { type HeldDocs, type PanePlanRef, readPlanDocs } from "./modPaneDocs.ts"
import { type HeldLines, readHeldLines, requestPage } from "./modPanePages.ts"
import type { CommandOutcome } from "./modSupport.ts"
import { PANE_NOW_TAB } from "./paneDetailView.tsx"
import type { PaneLogLine } from "./paneLog.ts"
import { paneLogRequest, parsePaneLogPage } from "./paneTaskLogModel.ts"

/** The line a task's log shows when the Makina engine sends a page that is not one. */
const PANE_LOG_UNREADABLE_TEXT = "the Makina engine sent a task log that cannot be read"

/** The line a task's log shows when it changed between the pages that read it. */
const PANE_LOG_CHANGED_TEXT =
  "The task log changed while it was read; it is read again on the next refresh"

/** A task whose detail tab is open: its plan's slug and its id. */
interface PaneTaskRef {
  readonly plan: string
  readonly task: string
}

/** What a detail tab is open on: a task or a plan. */
type PaneTabRef = PaneTaskRef | PanePlanRef

/** A task's whole log as it was last read whole, under the digest that names it. */
type HeldLog = HeldLines<PaneLogLine>

/**
 * The detail tabs, the active tab, and what each open tab holds: a task's log or a plan's documents, as
 * their lines or the reason they could not be read. `reading` numbers the reads of the open tabs, so a
 * read a newer one overtook changes nothing.
 */
interface PaneLogState {
  tabs: PaneTabRef[]
  active: string
  logs: Map<string, HeldLog | string>
  docs: Map<string, HeldDocs | string>
  reading: number
}

/** The key of a task's detail tab, unique per task. */
function paneTaskKey(ref: PaneTaskRef): string {
  return JSON.stringify([ref.plan, ref.task])
}

/** The key of a detail tab: a task's, or a plan's, which is the slug alone and so never a task's. */
function paneTabKey(ref: PaneTabRef): string {
  if ("task" in ref) {
    return paneTaskKey(ref)
  }
  return JSON.stringify([ref.plan])
}

/**
 * Registry name of the state the dashboard pane's render hook and its presses share. A state of an
 * earlier shape stays behind under its own name, so this name changes with the shape.
 */
const PANE_DETAIL_TABS_REGISTRY_NAME = "claude-pane-detail-tabs"

/** The state the dashboard pane's render hook and its presses share; a reload keeps the tabs open. */
function paneLogState(): PaneLogState {
  return reloadSafeRegistry(
    PANE_DETAIL_TABS_REGISTRY_NAME,
    (): PaneLogState => ({
      tabs: [],
      active: PANE_NOW_TAB,
      logs: new Map(),
      docs: new Map(),
      reading: 0,
    }),
  )
}

/** Opens a detail tab, or focuses it when it is open already. */
function openTab(ref: PaneTabRef): void {
  const state = paneLogState()
  const key = paneTabKey(ref)
  if (!state.tabs.some((open) => paneTabKey(open) === key)) {
    state.tabs = [...state.tabs, ref]
  }
  state.active = key
}

/** Opens a task's detail tab, or focuses it when it is open already. */
function openTaskDetail(ref: PaneTaskRef): void {
  openTab(ref)
}

/** Opens a plan's detail tab, which shows its documents, or focuses it when it is open already. */
function openPlanDetail(ref: PanePlanRef): void {
  openTab(ref)
}

/** Closes a detail tab and drops what it held; closing the active one focuses the Now tab. */
function closeTaskDetail(key: string): void {
  const state = paneLogState()
  state.tabs = state.tabs.filter((open) => paneTabKey(open) !== key)
  state.logs.delete(key)
  state.docs.delete(key)
  if (state.active === key) {
    state.active = PANE_NOW_TAB
  }
}

/** Focuses a tab: one of the three fixed tabs, or an open detail. */
function selectPaneTab(key: string): void {
  paneLogState().active = key
}

/** A task's whole log, read page after page from the first line. */
function readTaskLog(
  request: (args: string) => Promise<CommandOutcome>,
  ref: PaneTaskRef,
  held: HeldLog | string | undefined,
): Promise<HeldLog | string> {
  return readHeldLines(
    (start) =>
      requestPage(request, {
        args: paneLogRequest({ ...ref, start }),
        parse: parsePaneLogPage,
        start,
        unreadable: PANE_LOG_UNREADABLE_TEXT,
      }),
    held,
    PANE_LOG_CHANGED_TEXT,
    "log",
  )
}

async function readDetailTab(
  request: (args: string) => Promise<CommandOutcome>,
  state: PaneLogState,
  reading: number,
  ref: PaneTabRef,
): Promise<void> {
  const key = paneTabKey(ref)
  let alreadyLoaded = state.docs.has(key)
  if ("task" in ref) {
    alreadyLoaded = state.logs.has(key)
  }
  if (key !== state.active && alreadyLoaded) {
    return
  }
  const held = (): boolean =>
    state.reading === reading && state.tabs.some((open) => paneTabKey(open) === key)
  try {
    if ("task" in ref) {
      const read = await readTaskLog(request, ref, state.logs.get(key))
      if (held()) {
        state.logs.set(key, read)
      }
      return
    }
    const read = await readPlanDocs(request, ref, state.docs.get(key))
    if (held()) {
      state.docs.set(key, read)
    }
  } catch (error) {
    if (!held()) {
      return
    }
    storeTabFailure(state, ref, key, plainCauseText(error))
  }
}

function storeTabFailure(state: PaneLogState, ref: PaneTabRef, key: string, reason: string): void {
  if ("task" in ref) {
    state.logs.set(key, reason)
    return
  }
  state.docs.set(key, reason)
}

/**
 * Reads every open detail tab: a task's log or a plan's documents. A tab closed while its read was under
 * way keeps nothing, a read a newer one overtook keeps nothing, and a failed read is held as its text,
 * so the pane shows the failure beside the tab rather than stale lines.
 */
async function readOpenDetails(request: (args: string) => Promise<CommandOutcome>): Promise<void> {
  const state = paneLogState()
  state.reading += 1
  const { reading } = state
  await forEachSequentially(state.tabs, (ref) => readDetailTab(request, state, reading, ref))
}

export type { HeldLog, PaneLogState, PaneTabRef, PaneTaskRef }
export {
  closeTaskDetail,
  openPlanDetail,
  openTaskDetail,
  PANE_DETAIL_TABS_REGISTRY_NAME,
  PANE_LOG_CHANGED_TEXT,
  paneLogState,
  paneTabKey,
  paneTaskKey,
  readOpenDetails,
  selectPaneTab,
}
