/**
 * A start refused before its plan could be read stays on the Now view with its cause, on the plan it
 * named or, when none can be found, under the name that was asked for.
 */
import { expect, test } from "bun:test"
import { join } from "node:path"
import { gitOk } from "../src/git.ts"
import { noop } from "../src/noop.ts"
import { loadNowView } from "../src/nowViewLoad.ts"
import type { ImplementDependencies } from "../src/pluginContract.ts"
import { startPlanRun } from "../src/pluginImplementStart.ts"
import { PluginLifetime } from "../src/pluginLifetime.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import { packetBody, packetFrontmatter, writePlanDirectory } from "./planFixture.ts"

const scratch = scratchDirectories("now-view-start-refusal-")
const SLUG = "0001-widget"

async function refusedStart(plan: string): Promise<string> {
  const root = await scratch()
  await initTestRepository(root)
  await writePlanDirectory(join(root, "docs/plans", SLUG), [
    { name: "0101-a.md", frontmatter: packetFrontmatter(), body: packetBody() },
  ])
  await gitOk(root, ["add", "docs"])
  await gitOk(root, ["commit", "-qm", "docs: publish the plan"])
  const dependencies = {
    api: { prompt: () => Promise.resolve({}), synthetic: () => Promise.resolve() },
    lifetime: new PluginLifetime(),
    log: noop,
  } as unknown as ImplementDependencies
  // The number names the plan; the directory it was shown with is no longer the one there.
  const expected = { root, directory: join(root, "docs/plans/0002-gone") }
  await startPlanRun(dependencies, { sessionId: "ses_main", root, plan, expected })
  return root
}

test("a refused start of a plan stays on its block with a new try", async () => {
  const root = await refusedStart("0001")
  const [block] = (await loadNowView(root, { work: undefined })).blocks
  expect(block).toMatchObject({ headline: "Start failed", state: "needs you" })
  expect(block?.subject.plan?.slug).toBe(SLUG)
  expect(block?.sentence).toContain("refused")
})

test("a refused start that names no plan stays under what was asked for", async () => {
  const root = await refusedStart("0009-nothing")
  const [block] = (await loadNowView(root, { work: undefined })).blocks
  expect(block).toMatchObject({ headline: "Start failed", subject: { title: "0009-nothing" } })
})
