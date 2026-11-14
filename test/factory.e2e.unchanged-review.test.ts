import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { checkoutOf, devWork, verdictReply } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

/**
 * A rejected task whose fixes touch only a lockfile: the change has moved, but the review diff
 * leaves lockfiles out, so there is nothing new for a reviewer to judge and no review is spawned.
 */
test(
  "a fix that changes nothing a review can judge is sent back to the developer, never reviewed again",
  async () => {
    let reviews = 0
    const fixes: string[] = []
    const h = await harness("unchanged-review", "true", {
      develop: async ({ prompt }) => {
        if (!prompt.includes("Reviewer notes:")) {
          return devWork(prompt)
        }
        fixes.push(prompt)
        await writeFile(join(checkoutOf(prompt), "Cargo.lock"), `# lock ${reviews}\n`)
        return "Refreshed the lockfile."
      },
      review: ({ prompt }) => {
        if (!prompt.includes("# Task 0101-")) {
          return verdictReply("ACCEPT")
        }
        reviews += 1
        return verdictReply("REJECT", [
          {
            title: "the proof is missing",
            severity: "major",
            file: "src/mathmod.ts:1",
            note: "no proof",
            fix: "add the proof",
          },
        ])
      },
    })
    expect(await h.run()).toStartWith("failed:")
    expect(reviews).toBe(1)
    // The developer is told the rejected work is unchanged, so the next attempt must change it.
    expect(fixes.length).toBeGreaterThan(1)
    expect(fixes[1]).toContain("has not changed since independent review rejected snapshot")
  },
  FACTORY_TEST_TIMEOUT_MS,
)
