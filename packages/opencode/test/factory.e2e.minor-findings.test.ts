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

/** A run whose takeover architect edits on every correction and whose reviewer rejects `rejections` times. */
function minorRun(name: string, rejections: number) {
  let reviews = 0
  return harness(name, "true", {
    develop: blocked,
    takeover: async ({ prompt, ordinal }) => {
      if (ordinal === 1) {
        return devWork(prompt)
      }
      await writeFile(join(checkoutOf(prompt), `correction-${ordinal}`), "a literal named\n")
      return completeReport("Named the literal.")
    },
    review: ({ prompt }) => {
      if (!prompt.includes("# Task 0101-")) {
        return verdictReply("ACCEPT")
      }
      reviews += 1
      if (reviews <= rejections) {
        return MINOR
      }
      return verdictReply("ACCEPT")
    },
  })
}

test(
  "a correction for a round that left only minor findings spends no retry, and the work is still fixed before it is accepted",
  async () => {
    const h = await minorRun("minor-only-rejection", 2)
    expect(await h.run()).toStartWith("completed:")
    const task = (await loadCheckpoint(h.root, PLAN_SLUG))?.tasks[TASK]
    expect(task?.minorCorrections).toBe(2)
    expect(task?.architectCorrections ?? 0).toBe(0)
    expect(h.logs).toContainEqual(
      expect.stringContaining("only minor findings are open, so this correction spends no retry"),
    )
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a third round of only minor findings spends the retry budget like any rejection",
  async () => {
    const h = await minorRun("minor-only-bounded", MINOR_ROUNDS)
    expect(await h.run()).toStartWith("completed:")
    const task = (await loadCheckpoint(h.root, PLAN_SLUG))?.tasks[TASK]
    expect(task?.minorCorrections).toBe(2)
    expect(task?.architectCorrections).toBe(1)
  },
  FACTORY_TEST_TIMEOUT_MS,
)
