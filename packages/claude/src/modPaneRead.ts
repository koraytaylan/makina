/**
 * The Claude Code mod's read of the dashboard pane: the pane state holder the render hook draws, the
 * engine model and plan rows each refresh reads into it, and the debug lines of a failed refresh. It
 * imports no other pane module of the mod, so the pane's render hook and a plan press both reach the
 * refresh without importing each other.
 */

import { PRODUCT_NAME } from "../../core/src/commandText.ts"
import { plainCauseText } from "../../core/src/errorMessage.ts"
import { printableExcerpt } from "../../core/src/excerpt.ts"
import { reloadSafeRegistry } from "../../core/src/hostRegistry.ts"
import type { NowAction, NowBlock, NowSection } from "../../core/src/nowViewTypes.ts"
import { commandLabel, MOD_REQUEST_COMMAND_NAME } from "./commandCatalog.ts"
import type { PaneShown, PaneState } from "./dashboardPaneView.tsx"
import { readOpenDetails } from "./modPaneLog.ts"
import { type HeldNow, NO_HELD_NOW, readNow } from "./modPaneNow.ts"
import {
  type HeldPlans,
  NO_HELD_PLANS,
  PANE_DATA_UNREADABLE_TEXT,
  readPlanRows,
} from "./modPanePlans.ts"
import { type CommandOutcome, engineCommandOutcome, logDebug } from "./modSupport.ts"
import type { ModHookContext } from "./modTypes.js"
import { LEGACY_PANE_REQUEST_ARGUMENT, PANE_REQUEST_ARGUMENT, parsePaneModel } from "./paneModel.ts"
import { markBandUnavailable } from "./progressBandHook.ts"

/**
 * Registry name of the pane state the dashboard render hook draws, shared by the command and the
 * refresh tick. A holder of an earlier shape stays behind under its own name across a plugin reload,
 * so this name changes with the holder's or the model's shape.
 */
const DASHBOARD_PANE_REGISTRY_NAME = "claude-dashboard-pane-now"
/** Registry name of held in-flight / grace-window action presses across reloads. */
const ACTION_PRESSES_REGISTRY_NAME = "claudePaneActionPresses"
const PRESS_KEY_SEPARATOR = "\u0000"

/** In-flight or recently sent press entry held across the admission grace window. */
interface HeldActionPress {
  readonly sent: boolean
  readonly expiresAt: number
}

function actionPresses(): Map<string, HeldActionPress> {
  return reloadSafeRegistry(ACTION_PRESSES_REGISTRY_NAME, () => new Map<string, HeldActionPress>())
}

function actionPressKey(
  action: Pick<NowAction, "kind" | "plan" | "task" | "target" | "item" | "destination">,
): string {
  const { kind, plan = "", task = "", target = "", item = "" } = action
  return [kind, plan, task, target, item, action.destination?.tracker].join(PRESS_KEY_SEPARATOR)
}

function liveActionKeys(shown: PaneShown): Set<string> {
  const keys = new Set<string>()
  const addActions = (actions: readonly NowAction[]): void => {
    for (const action of actions) {
      keys.add(actionPressKey(action))
    }
  }
  const addSection = (section: NowSection): void => {
    if (section.kind === "cards") {
      for (const card of section.cards) {
        addActions(card.actions)
      }
    } else {
      for (const row of section.rows) {
        addActions(row.actions)
      }
    }
  }
  const addBlock = (block: NowBlock): void => {
    addActions(block.actions)
    for (const section of block.sections) {
      addSection(section)
    }
  }
  addActions(shown.now.view.watch.actions ?? [])
  for (const block of shown.now.view.blocks) {
    addBlock(block)
  }
  for (const section of shown.now.view.quiet) {
    addSection(section)
  }
  for (const plan of shown.plans.rows) {
    if (plan.action !== undefined && plan.action !== "blocked") {
      keys.add(
        actionPressKey({
          kind: plan.action,
          plan: plan.slug,
        }),
      )
    }
  }
  return keys
}

function reconcilePressedActions(shown: PaneShown): void {
  const pressed = actionPresses()
  if (pressed.size === 0) {
    return
  }
  const live = liveActionKeys(shown)
  const now = Date.now()
  for (const [key, entry] of pressed) {
    if (entry.sent && (now >= entry.expiresAt || !live.has(key))) {
      pressed.delete(key)
    }
  }
}

/** What the pane says after a failed read, so a person knows what happens next. */
const PANE_NEXT_STEP = `It is read again at the next update; if it stays, reconnect the ${PRODUCT_NAME} server with /mcp.`

/** The line the pane shows when the engine's pane model cannot be read and no cause may be shown. */
const PANE_UNREADABLE_TEXT = `${PRODUCT_NAME}: dashboard data could not be read. ${PANE_NEXT_STEP}`

/** The debug sentence for a pane refresh that failed; the raw error stays out of it. */
const PANE_REFRESH_FAILED_TEXT = "the dashboard pane could not be refreshed"

/** Most characters of a failure a debug line carries; the rest is omitted. */
const MAX_REPORTED_ERROR_CHARACTERS = 512

/** The most characters of a cause the pane's line carries. */
const MAX_SHOWN_CAUSE_CHARACTERS = 200

/** What a failure line calls the pane's internal request, in place of the request command's name. */
const PANE_REQUEST_LABEL = "the dashboard request"

/** What one read of the engine's pane came to: what to draw, and the plan rows and Now view it holds. */
interface PaneRead {
  readonly shown: PaneShown
  readonly plans: HeldPlans
  readonly now: HeldNow
}

/** What the mod holds between reads, so a digest that did not change costs no page request. */
interface PaneHeld {
  readonly plans: HeldPlans
  readonly now: HeldNow
}

/**
 * The pane state holder: the registry keeps it across reloads, so a reloaded module still draws the pane.
 * `failure` is the text of the last failure the pane logged, cleared by a success, so a run of identical
 * failures on the refresh tick writes one debug line. `frame` counts refresh ticks, and picks the
 * spinner frame the pane draws. `plans` holds the plan rows and `now` the Now view last read whole, and
 * `reading` numbers the reads, so a read a newer one overtook changes nothing.
 */
interface PaneHolder {
  state: PaneState
  failure: string | undefined
  frame: number
  plans: HeldPlans
  now: HeldNow
  reading: number
}

/** The shared pane state the render hook draws and the command and refresh tick fill. */
function paneHolder(): PaneHolder {
  return reloadSafeRegistry(
    DASHBOARD_PANE_REGISTRY_NAME,
    (): PaneHolder => ({
      state: undefined,
      failure: undefined,
      frame: 0,
      plans: NO_HELD_PLANS,
      now: NO_HELD_NOW,
      reading: 0,
    }),
  )
}

/** The debug line of a failed read; its detail never shows the internal request command. */
function readFailure(detail: string): string {
  return `${PANE_REFRESH_FAILED_TEXT}: ${detail.replaceAll(commandLabel(MOD_REQUEST_COMMAND_NAME), PANE_REQUEST_LABEL)}`
}

/** The pane's line for a failed read, with the cause the failure names, if it names one. */
function unreadableLine(failure: string): string {
  const prefix = `${PANE_REFRESH_FAILED_TEXT}: `
  if (!failure.startsWith(prefix)) {
    return PANE_UNREADABLE_TEXT
  }
  const cause = printableExcerpt(failure.slice(prefix.length), MAX_SHOWN_CAUSE_CHARACTERS)
  return `${PRODUCT_NAME}: dashboard data could not be read (${cause}). ${PANE_NEXT_STEP}`
}

/** The mod's internal request command, sent with the argument of each read the pane makes. */
function paneRequest($: ModHookContext): (args: string) => Promise<CommandOutcome> {
  return (args) => engineCommandOutcome($, MOD_REQUEST_COMMAND_NAME, args)
}

/** Reads the engine's pane model and any Now view or plan rows it changed, or says why it could not be read. */
async function readPaneModel($: ModHookContext, held: PaneHeld): Promise<PaneRead | string> {
  const request = paneRequest($)
  try {
    let outcome = await request(PANE_REQUEST_ARGUMENT)
    if (outcome.reason === "invalid-arguments") {
      outcome = await request(LEGACY_PANE_REQUEST_ARGUMENT)
    }
    if (!outcome.ok) {
      return readFailure(outcome.text)
    }
    const model = parsePaneModel(outcome.text)
    if (model === undefined) {
      return readFailure(PANE_DATA_UNREADABLE_TEXT)
    }
    const [plans, now] = await Promise.all([
      readPlanRows(request, model.plans, held.plans),
      readNow(request, model.now, held.now),
    ])
    if (typeof plans === "string") {
      return readFailure(plans)
    }
    if (typeof now === "string") {
      return readFailure(now)
    }
    if (now.now === undefined) {
      return readFailure(PANE_DATA_UNREADABLE_TEXT)
    }
    return { shown: { now: now.now, plans: { ...model.plans, rows: plans.rows } }, plans, now }
  } catch {
    return PANE_REFRESH_FAILED_TEXT
  }
}

/**
 * Reads the engine's pane model into the pane state and returns why it could not be read, or undefined
 * once it was. A refused, failed or unreadable reply shows the unavailable line, so a stale model is
 * never drawn as current. A read that a newer one overtook leaves the pane to it.
 */
async function readDashboardPane($: ModHookContext): Promise<string | undefined> {
  const holder = paneHolder()
  holder.reading += 1
  const { reading } = holder
  const read = await readPaneModel($, { plans: holder.plans, now: holder.now })
  if (holder.reading !== reading) {
    return undefined
  }
  if (typeof read === "string") {
    holder.state = unreadableLine(read)
    return read
  }
  holder.plans = read.plans
  holder.now = read.now
  holder.state = read.shown
  reconcilePressedActions(read.shown)
  try {
    await readOpenDetails(paneRequest($))
  } catch (error) {
    logPaneFailure($, readFailure(plainCauseText(error)))
  }
  return undefined
}

/**
 * The pane's and band's state once the mod gave up on the engine: nothing the engine sends can say
 * so, and the view last drawn would read as current. A read in flight is overtaken.
 */
function markEngineLost(cause: string): void {
  const holder = paneHolder()
  holder.reading += 1
  holder.state = `${PRODUCT_NAME}: lost the connection to the engine (${printableExcerpt(cause, MAX_SHOWN_CAUSE_CHARACTERS)}). Run a ${PRODUCT_NAME} command to reconnect; if that fails, reconnect the ${PRODUCT_NAME} server with /mcp.`
  markBandUnavailable()
}

/** Refreshes the pane's model; a failure is logged once per run of identical failures, and a success clears the run. */
async function refreshDashboardPane($: ModHookContext): Promise<void> {
  const failure = await readDashboardPane($)
  if (failure === undefined) {
    paneHolder().failure = undefined
    return
  }
  logPaneFailure($, failure)
}

/** Logs a pane failure, a routine one, to debug unless it repeats the failure logged last. */
function logPaneFailure($: ModHookContext, text: string): void {
  const holder = paneHolder()
  if (holder.failure === text) {
    return
  }
  holder.failure = text
  logDebug($, printableExcerpt(text, MAX_REPORTED_ERROR_CHARACTERS))
}

export {
  actionPresses,
  actionPressKey,
  DASHBOARD_PANE_REGISTRY_NAME,
  logPaneFailure,
  markEngineLost,
  PANE_REFRESH_FAILED_TEXT,
  PANE_UNREADABLE_TEXT,
  paneHolder,
  paneRequest,
  reconcilePressedActions,
  refreshDashboardPane,
}
