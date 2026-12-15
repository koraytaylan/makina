/**
 * When the mod opens the dashboard pane by itself: when work starts, and when work starts needing a
 * person. The engine's band answer carries the reasons the Now view gives (`opens`); the one rule that
 * turns them into an open (`openDecision`) is the core's, shared with the other host. The memory of the
 * reasons seen lives in the registry, so a plugin reload does not make the next look a first one: at a
 * first look only work opens the pane, since a block that needs a person was left by an earlier session.
 * The pane opens without the keyboard, so a person typing in the prompt keeps typing; a pane the person
 * closed stays closed until a reason it has not seen. Only the main chat opens it, and a reading the mod
 * could not use changes neither what it remembers nor the pane.
 */

import { PRODUCT_NAME, SUMMARY_COMMAND_NAME } from "../../core/src/commandText.ts"
import { reloadSafeRegistry } from "../../core/src/hostRegistry.ts"
import { type OpenMemory, openDecision } from "../../core/src/nowViewOpen.ts"
import type { BandReading } from "./bandModel.ts"
import { openDashboardPane } from "./modPane.ts"
import { isMainChatSession, logDebug, toastText } from "./modSupport.ts"
import type { ModHookContext } from "./modTypes.js"
import { progressBandHolder } from "./progressBandHook.ts"

/** Registry name of the reasons the mod has seen at its last look, kept across a plugin reload. */
const PANE_OPEN_MEMORY_REGISTRY_NAME = "claude-pane-open-memory"

/** The reasons seen at the last look; none before the first look of the mod's process. */
interface OpenHolder {
  memory: OpenMemory | undefined
}

function openHolder(): OpenHolder {
  return reloadSafeRegistry(
    PANE_OPEN_MEMORY_REGISTRY_NAME,
    (): OpenHolder => ({ memory: undefined }),
  )
}

/** The toast of a pane that could not be placed: the work that started, and the command that opens the dashboard. */
function unplacedText(reading: Exclude<BandReading, { kind: "unavailable" }>): string {
  const tail = `/${SUMMARY_COMMAND_NAME} opens the dashboard.`
  if (reading.kind === "active") {
    const { subject, text } = reading.band
    return `${PRODUCT_NAME}: ${subject} — ${text}. ${tail}`
  }
  return `${PRODUCT_NAME}: work started. ${tail}`
}

/**
 * Opens the dashboard pane when the band reading the mod last read gives a reason it has not seen. A
 * pane already placed is left as it is; one that could not be placed gives a toast in its place.
 * @returns Whether the pane was opened and drawn now.
 */
async function openPaneForWork($: ModHookContext): Promise<boolean> {
  const reading = progressBandHolder().state
  if (reading === undefined || reading.kind === "unavailable" || !(await isMainChatSession($))) {
    return false
  }
  const holder = openHolder()
  const decision = openDecision(holder.memory, reading.opens, { incomplete: reading.incomplete })
  holder.memory = decision.memory
  if (!decision.open || progressBandHolder().paneShown === true) {
    return false
  }
  logDebug($, `the dashboard pane opens by itself (redraw pace ${reading.pace})`)
  if (await openDashboardPane($)) {
    return true
  }
  $.ui.toast(toastText(unplacedText(reading)))
  return false
}

export { openPaneForWork, PANE_OPEN_MEMORY_REGISTRY_NAME }
