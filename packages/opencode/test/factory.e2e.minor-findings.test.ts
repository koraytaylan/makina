/** Review rounds that leave only minor findings: their corrections spend no retry budget, twice. */
import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { completeReport, failedReport } from "@makina/core/test/developerReport.ts"
import { PLAN_SLUG } from "./factoryE2eConflictHelpers.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { blockTask0101 } from "./factoryE2eProtectedHelpers.ts"
import { checkoutOf, devWork, verdictReply } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

const TASK = "add-math-functions"
const blocked = blockTask0101(() => failedReport("A structural blocker", ["Tried"], ["It fails"]))
const MINOR = verdictReply("REJECT", [{ title: "an unnamed literal", severity: "minor" }])
/** Rounds that reject with only the minor finding before the scripted reviewer accepts. */
const MINOR_ROUNDS = 3

/** The task's checkpoint record, as the run saved it. */
type TaskRecord = NonNullable<Awaited<ReturnType<typeof loadCheckpoint>>>["tasks"][string]

/** A minor-only run and the task's saved record when the review after the second free correction began. */
interface MinorRun {
  h: Awaited<ReturnType<typeof harness>>
  afterFreeCorrections: () => TaskRecord | undefined
}

/**
 * A run whose takeover architect edits on every correction and whose reviewer rejects `rejections` times. The task's
 * saved record is read when the third review begins, after the two free corrections: up to that review a run with more minor
 * rounds is the same run as one whose reviewer accepts there.
 */
async function minorRun(name: string, rejections: number): Promise<MinorRun> {
  let reviews = 0
  let snapshot: TaskRecord | undefined
  const h = await harness(name, "true", {
    develop: blocked,
    takeover: async ({ prompt, ordinal }) => {
      if (ordinal === 1) {
        return devWork(prompt)
      }
      await writeFile(join(checkoutOf(prompt), `correction-${ordinal}`), "a literal named\n")
      return completeReport("Named the literal.")
    },
    review: async ({ prompt }) => {
      if (!prompt.includes("# Task 0101-")) {
        return verdictReply("ACCEPT")
      }
      reviews += 1
      if (reviews === MINOR_ROUNDS) {
        snapshot = (await loadCheckpoint(h.root, PLAN_SLUG))?.tasks[TASK]
      }
      if (reviews <= rejections) {
        return MINOR
      }
      return verdictReply("ACCEPT")
    },
  })
  return { h, afterFreeCorrections: () => snapshot }
}

test(
  "corrections for rounds that left only minor findings spend no retry and the work is still fixed, and a third round of only minor findings spends the retry budget like any rejection",
  async () => {
    const { h, afterFreeCorrections } = await minorRun("minor-only-bounded", MINOR_ROUNDS)
    expect(await h.run()).toStartWith("completed:")
    // When the review after the two free corrections began, they had spent no retry.
    const free = afterFreeCorrections()
    expect(free?.minorCorrections).toBe(2)
    expect(free?.architectCorrections ?? 0).toBe(0)
    expect(h.logs).toContainEqual(
      expect.stringContaining("only minor findings are open, so this correction spends no retry"),
    )
    const task = (await loadCheckpoint(h.root, PLAN_SLUG))?.tasks[TASK]
    expect(task?.minorCorrections).toBe(2)
    expect(task?.architectCorrections).toBe(1)
  },
  FACTORY_TEST_TIMEOUT_MS,
)
