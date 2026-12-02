/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */

/**
 * The drawing of the progress band (P5-D2): the mod's ui.render hook for the AbovePrompt component
 * returns this tree, built from the element table the platform hands the hook. While no run is
 * active the tree is undefined, so the hook passes to the engine's own band and the band stays empty.
 * An active run shows its bounded line and, when its plan state is unreadable, a line naming that.
 */

import { PRODUCT_NAME } from "../../core/src/commandText.ts"
import type { BandReading } from "./bandModel.ts"
import type { ModElements, ModNode } from "./modTypes.js"

/** The line the band shows when the engine's band reply cannot be read, so no stale band is drawn as current. */
const UNAVAILABLE_TEXT = `${PRODUCT_NAME}: run progress could not be read`

/** The band's tree for one reading, or undefined when the band draws nothing (no reading yet, or no active run). */
function progressBandTree(
  elements: ModElements,
  reading: BandReading | undefined,
): ModNode | undefined {
  const { Box, Text } = elements
  if (reading === undefined || reading.kind === "idle") {
    return undefined
  }
  if (reading.kind === "unavailable") {
    return <Text dimColor={true}>{UNAVAILABLE_TEXT}</Text>
  }
  const { text, unreadable } = reading.model
  const lines: ModNode[] = [<Text>{text}</Text>]
  if (unreadable !== undefined) {
    lines.push(<Text dimColor={true}>{unreadable}</Text>)
  }
  return <Box flexDirection="column">{lines}</Box>
}

export { progressBandTree, UNAVAILABLE_TEXT }
