/** A completed plan's STATUS.md summary lines, which the host rewrites so they stop saying what the plan's status marker no longer does. */
import { readFile, writeFile } from "node:fs/promises"
import { countOf } from "./countText.ts"
import {
  planStatusBulletPattern,
  statusHeadingPattern,
  statusIntegrationBulletPattern,
  statusProgressBulletPattern,
} from "./patterns.ts"
import { factoryRunsSections } from "./status.ts"
import { ROLLUP_COMPLETE } from "./statusRollup.ts"

/** What a plan's completion record states. */
interface CompletionFacts {
  /** The tasks that ran and landed. */
  readonly landed: number
  /** The gated tasks left out of the run. */
  readonly skipped: number
  /** The integration rounds it took. */
  readonly rounds: number
}

/**
 * `text` with its heading's status suffix and its Status, Progress and Integration bullets stating
 * completion; a line the record does not have stays absent, and the Factory runs section keeps the
 * history. Replacer functions keep every value literal.
 */
function completedSummary(text: string, { landed, skipped, rounds }: CompletionFacts): string {
  const { before, heading = "", runs, after } = factoryRunsSections(text)
  let progress = `${landed}/${landed} tasks done`
  if (skipped > 0) {
    progress += `; ${skipped} gated skipped`
  }
  const summary = before
    .replace(statusHeadingPattern, (_, title: string) => `${title}${ROLLUP_COMPLETE}`)
    .replace(planStatusBulletPattern, () => `- **Status:** ${ROLLUP_COMPLETE}.`)
    .replace(statusProgressBulletPattern, () => `- **Progress:** ${progress}.`)
    .replace(
      statusIntegrationBulletPattern,
      () => `- **Integration:** accepted after ${countOf(rounds, "round")}.`,
    )
  return `${summary}${heading}${runs}${after}`
}

/** Rewrite the summary lines of the STATUS.md at `path`. */
async function writeCompletionSummary(path: string, facts: CompletionFacts): Promise<void> {
  await writeFile(path, completedSummary(await readFile(path, "utf8"), facts))
}

export { completedSummary, writeCompletionSummary }
