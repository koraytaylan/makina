/**
 * The mod's side of the progress band (P5-D2): the state its render hook draws, the read that fills
 * it on the refresh tick, and the hook itself. The read asks the engine for the band request, so the
 * mod never reads plan state; a failed read is an unavailable band, never a stale one drawn as current.
 */

import { reloadSafeRegistry } from "../../core/src/hostRegistry.ts"
import { BAND_REQUEST_ARGUMENT, type BandReading, parseBandReading } from "./bandModel.ts"
import type { ModOn } from "./modTypes.js"
import { progressBandTree } from "./progressBandView.tsx"

/** Registry name of the progress band state the band's render hook draws, shared by the refresh tick. */
const PROGRESS_BAND_REGISTRY_NAME = "claude-progress-band"

/** The band state holder: the registry keeps it across reloads, so a reloaded module still draws the band. */
interface BandHolder {
  state: BandReading | undefined
  /** The dashboard pane is on screen, and says all the band would; the band then draws nothing. */
  paneShown?: boolean
}

/** Shows the band as unavailable without asking the engine, which the mod can no longer reach. */
function markBandUnavailable(): void {
  progressBandHolder().state = { kind: "unavailable" }
}

/** The engine's answer to one /makina request: whether it answered, and its text or refusal. */
interface BandAnswer {
  readonly ok: boolean
  readonly text: string
}

/** Asks the engine for one /makina argument and returns its answer; the mod supplies the bridge call. */
type AskEngine = (args: string) => Promise<BandAnswer>

/** The shared band state the render hook draws and the refresh tick fills. */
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

/** The band reading of one engine read; a read that throws reads as unavailable, never as the previous band. */
async function bandReadingFromEngine(askEngine: AskEngine): Promise<BandReading> {
  try {
    return bandReadingOf(await askEngine(BAND_REQUEST_ARGUMENT))
  } catch {
    return { kind: "unavailable" }
  }
}

/**
 * Reads the progress band into the band state. A read that throws is unavailable as well, so the
 * band it had drawn is never kept as current. The band needs no placed pane: the prompt's band is
 * always drawn, so every refresh reads it whatever the pane does. The caller redraws.
 */
async function refreshProgressBand(askEngine: AskEngine): Promise<void> {
  progressBandHolder().state = await bandReadingFromEngine(askEngine)
}

/**
 * Registers the render hook that draws the progress band above the prompt. While no run is active the
 * band draws nothing, so the hook passes to the engine's own band beneath.
 */
function registerProgressBand(on: ModOn): void {
  on("ui.render", { component: "AbovePrompt" }, ($, e, next) => {
    const { state, paneShown } = progressBandHolder()
    const tree = progressBandTree($.ui.resolve(e), state)
    if (tree === undefined || paneShown === true) {
      return next(e)
    }
    return Promise.resolve(tree)
  })
}

export { markBandUnavailable, progressBandHolder, refreshProgressBand, registerProgressBand }
