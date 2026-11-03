/**
 * The mod's side of the progress band (P5-D2): the state its render hook draws, the read that fills
 * it on the status tick, and the hook itself. The read asks the engine for the band request, so the
 * mod never reads plan state; a failed read is an unavailable band, never a stale one drawn as current.
 */

import { reloadSafeRegistry } from "../hostRegistry.ts"
import { BAND_REQUEST_ARGUMENT, type BandReading, parseBandReading } from "./bandModel.ts"
import type { ModHookContext, ModOn } from "./modTypes.js"
import { progressBandTree } from "./progressBandView.tsx"

/** Registry name of the progress band state the band's render hook draws, shared by the status tick. */
const PROGRESS_BAND_REGISTRY_NAME = "claudeProgressBand"

/** The band state holder: the registry keeps it across reloads, so a reloaded module still draws the band. */
interface BandHolder {
  state: BandReading | undefined
}

/** The engine's answer to one /makina request: whether it answered, and its text or refusal. */
interface BandAnswer {
  readonly ok: boolean
  readonly text: string
}

/** Asks the engine for one /makina argument and returns its answer; the mod supplies the bridge call. */
type AskEngine = (args: string) => Promise<BandAnswer>

/** The shared band state the render hook draws and the status tick fills. */
function progressBandHolder(): BandHolder {
  return reloadSafeRegistry(PROGRESS_BAND_REGISTRY_NAME, (): BandHolder => ({ state: undefined }))
}

/** The reading of one engine answer: a refused answer is unavailable, never an idle band. */
function bandReadingOf(answer: BandAnswer): BandReading {
  if (!answer.ok) {
    return { kind: "unavailable" }
  }
  return parseBandReading(answer.text)
}

/**
 * Reads the progress band into the band state and redraws it. The band needs no placed pane: the
 * prompt's band is always drawn, so every status tick redraws it whatever the pane does.
 */
async function refreshProgressBand(
  $: ModHookContext,
  signal: AbortSignal,
  askEngine: AskEngine,
): Promise<void> {
  progressBandHolder().state = bandReadingOf(await askEngine(BAND_REQUEST_ARGUMENT))
  if (!signal.aborted) {
    $.ui.invalidate("ui.render")
  }
}

/**
 * Registers the render hook that draws the progress band above the prompt. While no run is active the
 * band draws nothing, so the hook passes to the engine's own band beneath.
 */
function registerProgressBand(on: ModOn): void {
  on("ui.render", { component: "AbovePrompt" }, ($, e, next) => {
    const tree = progressBandTree($.ui.resolve(e), progressBandHolder().state)
    if (tree === undefined) {
      return next(e)
    }
    return Promise.resolve(tree)
  })
}

export { progressBandHolder, refreshProgressBand, registerProgressBand }
