/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */

/**
 * The drawing of the progress band: the mod's ui.render hook for the AbovePrompt component returns this
 * tree, built from the element table the platform hands the hook. While nothing is under way the tree is
 * undefined, so the hook passes to the engine's own band and the band stays empty. Otherwise it is one
 * line: the first block's subject in bold, its step in the color of its tone, then the tally bar with its
 * counter while tasks run, and the block's sentence (in the tone's color while a person is needed).
 */

import { PRODUCT_NAME } from "../../core/src/commandText.ts"
import type { NowBand } from "../../core/src/nowViewTypes.ts"
import { RUN_TASK_BAR_EMPTY_CELL, RUN_TASK_BAR_FILLED_CELL } from "../../core/src/runTaskView.ts"
import type { BandReading } from "./bandModel.ts"
import type { ModElements, ModNode } from "./modTypes.js"
import { progressBar, truncate } from "./paneDraw.ts"
import { afterDot, toneColor } from "./paneNowDraw.ts"

/** The line the band shows when the engine's band reply cannot be read, so no stale band is drawn as current. */
const UNAVAILABLE_TEXT = `${PRODUCT_NAME}: run progress could not be read`

/** What separates the parts of the band's line. */
const SEPARATOR = " · "

/** The most cells the subject keeps; the surface fits the rest of the line. */
const SUBJECT_CELLS = 40

/** The cells the tally bar is drawn across. */
const BAR_CELLS = 12

/** The color of the band's sentence: the tone's own where a person is needed, quiet otherwise. */
function sentenceColor(band: NowBand): string | undefined {
  if (band.tone === "wait" || band.tone === "failed") {
    return toneColor(band.tone)
  }
  return undefined
}

/** The tally bar and its counter, as one run of texts. */
function barNodes(elements: ModElements, progress: NonNullable<NowBand["progress"]>): ModNode[] {
  const { Text } = elements
  const segments = progressBar(progress.tally, BAR_CELLS).map((segment) => {
    let cell = RUN_TASK_BAR_FILLED_CELL
    if (segment.empty) {
      cell = RUN_TASK_BAR_EMPTY_CELL
    }
    return (
      <Text color={segment.color} dimColor={segment.empty}>
        {cell.repeat(segment.cells)}
      </Text>
    )
  })
  return [
    <Text dimColor={true}>{SEPARATOR}</Text>,
    ...segments,
    <Text dimColor={true}>{` ${progress.counter}`}</Text>,
  ]
}

/** The line of one band: subject, step, the bar while tasks run, then the sentence. */
function bandLine(elements: ModElements, band: NowBand): ModNode {
  const { Box, Text } = elements
  const color = sentenceColor(band)
  const bar: ModNode[] = []
  if (band.progress !== undefined) {
    bar.push(...barNodes(elements, band.progress))
  }
  return (
    <Box flexDirection="row">
      <Text weight="bold">{truncate(band.subject, SUBJECT_CELLS)}</Text>
      <Text dimColor={true}>{SEPARATOR}</Text>
      <Text color={toneColor(band.tone)} weight="bold">
        {band.step}
      </Text>
      {bar}
      <Text color={color} dimColor={color === undefined}>
        {afterDot(band.text)}
      </Text>
    </Box>
  )
}

/** The band's tree for one reading, or undefined when the band draws nothing (no reading yet, or nothing under way). */
function progressBandTree(
  elements: ModElements,
  reading: BandReading | undefined,
): ModNode | undefined {
  const { Text } = elements
  if (reading === undefined || reading.kind === "idle") {
    return undefined
  }
  if (reading.kind === "unavailable") {
    return <Text dimColor={true}>{UNAVAILABLE_TEXT}</Text>
  }
  return bandLine(elements, reading.band)
}

export { progressBandTree, UNAVAILABLE_TEXT }
