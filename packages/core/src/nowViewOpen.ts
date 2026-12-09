/**
 * Why a host opens its sidebar: one reason for each block that is at work or repairing, and one for
 * each block that needs a person. A host opens once for each reason it has not seen, so a block that
 * stays does not open the sidebar again, and a block that changes from work to needing a person does.
 */
import type { NowBlock } from "./nowViewTypes.ts"

/** The reason a block at work or repairing gives, after its id. */
const OPEN_FOR_WORK = "work"
/** The reason a block that needs a person gives, after its id. */
const OPEN_FOR_NEEDS = "needs"

/** The reasons of `blocks`, in their order: none for a block that waits in review. */
function openReasons(blocks: readonly NowBlock[]): string[] {
  const reasons: string[] = []
  for (const block of blocks) {
    if (block.state === "working" || block.state === "repairing") {
      reasons.push(`${block.id}|${OPEN_FOR_WORK}`)
    } else if (block.state === "needs you") {
      reasons.push(`${block.id}|${OPEN_FOR_NEEDS}`)
    }
  }
  return reasons
}

export { OPEN_FOR_NEEDS, OPEN_FOR_WORK, openReasons }
