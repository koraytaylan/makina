/**
 * What the Now view says while a real factory run is in each phase that is not task work: the
 * readiness proof of a resume, the host steps before the first task, and the landing and cleanup
 * after the last one. The view is read while the run waits for its own chat line, so each reading
 * is of the very step that line announces.
 */
import { expect, test } from "bun:test"
import { requestStop } from "@makina/core/checkpointStop.ts"
import { noop } from "@makina/core/noop.ts"
import { loadNowView } from "@makina/core/nowViewLoad.ts"
import type { NowBlock } from "@makina/core/nowViewTypes.ts"
import { stageRecorder } from "@makina/core/stageRecord.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, DEVELOP } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

const SLUG = "0001-add-math-module"

/** One reading of the plan's block, taken as the run said `said` in its chat. */
interface Reading {
  readonly said: string
  readonly block: NowBlock | undefined
}

/** Read the view at each chat line the run posts, and keep what it showed. */
function readAtEachLine(h: Awaited<ReturnType<typeof harness>>): Reading[] {
  const readings: Reading[] = []
  const post = h.api.synthetic.bind(h.api)
  h.api.synthetic = async (input) => {
    const { blocks } = await loadNowView(h.root, { work: undefined })
    readings.push({ said: String(input.text), block: blocks[0] })
    return post(input)
  }
  return readings
}

/**
 * What the view showed at the line that holds `words`.
 * @throws {Error} When the run said no such line, or the view held no block at it.
 */
function readingAt(readings: readonly Reading[], words: string): NowBlock {
  const block = readings.find((reading) => reading.said.includes(words))?.block
  if (block === undefined) {
    throw new Error(`no block was on the view at "${words}"`)
  }
  return block
}

test(
  "a resumed run reads as starting through its proof and its setup, and names what follows its tasks",
  async () => {
    const recordStage = stageRecorder(noop)
    let stopOnce = true
    const h = await harness(
      "now-view-execution",
      "git diff --check",
      {
        develop: async (turn) => {
          if (stopOnce) {
            stopOnce = false
            await requestStop(h.root, SLUG, "dashboard")
          }
          return DEVELOP(turn)
        },
        review: ACCEPT,
      },
      { onTaskStage: recordStage },
    )
    expect(await h.run()).toStartWith("stopped")
    const readings = readAtEachLine(h)

    expect(await h.run()).toStartWith("completed")

    for (const words of ["checking plan", "resolving the role models", "validating the plan"]) {
      expect(readingAt(readings, words)).toMatchObject({ headline: "Starting" })
    }
    expect(readingAt(readings, "validating the plan").sentence).toStartWith("Readiness proof")
    expect(readingAt(readings, "for interrupted edits")).toMatchObject({
      headline: "Starting",
      sentence: "Checking the integration checkout for interrupted edits.",
    })
    expect(readingAt(readings, "creating the integration checkout")).toMatchObject({
      headline: "Starting",
      sentence: "Creating the integration checkout.",
    })
    expect(readingAt(readings, "checking the plan record")).toMatchObject({
      headline: "Starting",
      sentence: "Checking the plan record against its checkout.",
    })
    expect(readingAt(readings, "on the base branch")).toMatchObject({
      headline: "Landing the plan",
    })
    expect(readingAt(readings, "cleaning up its branch")).toMatchObject({
      headline: "Cleaning up",
      actions: [],
    })
  },
  FACTORY_TEST_TIMEOUT_MS,
)
