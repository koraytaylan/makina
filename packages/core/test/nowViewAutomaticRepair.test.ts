/** The host's own repair of a plan refused at its start, on the Now view: the refusal it works on. */
import { expect, test } from "bun:test"
import { loadNowView } from "../src/nowViewLoad.ts"
import type { NowView } from "../src/nowViewTypes.ts"
import { readOperations } from "../src/operationRecords.ts"
import { planDirPath } from "../src/planPaths.ts"
import { PluginLifetime } from "../src/pluginLifetime.ts"
import { repairFailedRun } from "../src/pluginSelfRepair.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import { packetBody, packetFrontmatter, writePlanDirectory } from "./planFixture.ts"
import { dependencies, lastRepairBudget, SLUG, supervisionOf } from "./pluginSelfRepairFixture.ts"
import { within } from "./timing.ts"

const scratch = scratchDirectories("makina-now-view-repair-")
const REFUSAL = "the plan declares no execution check"

test("the automatic repair of a refused start shows the refusal it repairs, and nothing once it ends", async () => {
  const root = await scratch()
  await initTestRepository(root)
  await writePlanDirectory(planDirPath(root, SLUG), [
    { name: "0101-a.md", frontmatter: packetFrontmatter(), body: packetBody() },
  ])
  let during: NowView | undefined
  const supervision = supervisionOf(new PluginLifetime(), async () => {
    during = await loadNowView(root, { work: undefined })
    throw new Error("the repair did not close")
  })
  await within(
    repairFailedRun(dependencies(root), REFUSAL, supervision, {
      budget: lastRepairBudget(),
      prior: 0,
    }),
    "the repair to end",
  )
  expect(during?.blocks).toMatchObject([
    { state: "repairing", headline: "Repairing by itself", sentence: REFUSAL },
  ])
  const cards = during?.blocks[0]?.sections.flatMap((section) => {
    if (section.kind === "cards") {
      return [...section.cards]
    }
    return []
  })
  expect(cards).toMatchObject([{ cause: `Blocker: ${REFUSAL}` }])
  expect(await readOperations(root)).toEqual([])
})
