import { expect, test } from "bun:test"
import { appendFile, chmod } from "node:fs/promises"
import { join } from "node:path"
import { completeReport } from "@makina/core/test/developerReport.ts"
import type { ScriptHandler } from "./factoryE2eFakeSession.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { checkoutOf, devWork, verdictReply } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

/** The class the first round rejects with, and the id a later round retires it by. */
const FIRST_CLASS = {
  title: "every exported function lacks a usage comment",
  severity: "major",
  file: "src/mathmod.ts:4",
  note: "add() has none",
  fix: "comment every exported function",
}
const FIRST_CLASS_ID = "L1"

/** A finding on the file whose mode the fix changed, which no hunk of the change shows. */
const MODE_FINDING = {
  title: "the module must not be executable",
  severity: "major",
  file: "src/mathmod.ts",
  note: "a source module is not a program",
  fix: "restore the module's mode",
}

/** A finding at a line the fix, which appends to the module, never touches. */
const UNTOUCHED_FINDING = {
  title: "the module has no module doc",
  severity: "major",
  file: "src/mathmod.ts:1",
  note: "no doc comment",
  fix: "document the module",
}

const EXECUTABLE_MODE = 0o755
const PLAIN_MODE = 0o644

/** The reviews of a run rejected twice and then accepted. */
const REVIEWS_OF_TWO_FIXES = 3

/** The last review that rejects over untouched code: the round after the fix and its two fresh rounds. */
const LAST_DROPPED_REVIEW = 4

test(
  "a later round's finding on a file the fix changed without changing a line of it goes to the fixer",
  async () => {
    const fixes: string[] = []
    let reviews = 0
    const fix: ScriptHandler = async ({ prompt }) => {
      if (!prompt.includes("Reviewer notes:")) {
        return devWork(prompt)
      }
      fixes.push(prompt)
      const module = join(checkoutOf(prompt), "src", "mathmod.ts")
      if (fixes.length === 1) {
        // The whole fix is the file's mode, so the change since the rejection has no hunk.
        await chmod(module, EXECUTABLE_MODE)
        return completeReport("Made the module executable.")
      }
      await chmod(module, PLAIN_MODE)
      return completeReport("Restored the module's mode.")
    }
    const h = await harness("review-dropped-mode-change", "true", {
      develop: fix,
      takeover: fix,
      review: () => {
        reviews += 1
        if (reviews === 1) {
          return verdictReply("REJECT", [FIRST_CLASS])
        }
        if (reviews === 2) {
          return verdictReply("REJECT", [MODE_FINDING], [FIRST_CLASS_ID])
        }
        return verdictReply("ACCEPT")
      },
    })
    expect(await h.run(), h.logs.join("\n")).toStartWith("completed:")
    expect(h.logs.some((line) => line.includes("review dropped"))).toBe(false)
    expect(reviews).toBe(REVIEWS_OF_TWO_FIXES)
    expect(fixes).toHaveLength(2)
    expect(fixes[1]).toContain(MODE_FINDING.title)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a review that keeps rejecting over code the task did not change reaches the architect with the dropped finding named",
  async () => {
    const takeovers: string[] = []
    let reviews = 0
    const h = await harness("review-dropped-escalation", "true", {
      develop: async ({ prompt }) => {
        const work = await devWork(prompt)
        if (prompt.includes("Reviewer notes:")) {
          await appendFile(join(checkoutOf(prompt), "src", "mathmod.ts"), "// fixed\n")
        }
        return work
      },
      takeover: ({ prompt }) => {
        takeovers.push(prompt)
        return devWork(prompt)
      },
      review: () => {
        reviews += 1
        if (reviews === 1) {
          return verdictReply("REJECT", [FIRST_CLASS])
        }
        if (reviews <= LAST_DROPPED_REVIEW) {
          return verdictReply("REJECT", [UNTOUCHED_FINDING], [FIRST_CLASS_ID])
        }
        return verdictReply("ACCEPT")
      },
    })
    expect(await h.run(), h.logs.join("\n")).toStartWith("completed:")
    // The architect is told what the reviewers found and that the host, not they, set it aside.
    const cause = takeovers[0] ?? ""
    expect(cause).toContain("the host dropped every finding")
    expect(cause).toContain(`${UNTOUCHED_FINDING.title}, at ${UNTOUCHED_FINDING.file}`)
    expect(cause).not.toContain("left no finding to fix")
  },
  FACTORY_TEST_TIMEOUT_MS,
)
