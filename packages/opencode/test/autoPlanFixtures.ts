/** The plans an auto mode test publishes beside the fixture's own. */
import { cp, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { commitAll } from "@makina/core/gitTree.ts"
import { root } from "./pluginImplementationHarness.ts"

/** The slug of the plan the fixture repository holds. */
const FIRST_SLUG = "0001-result"
/** The slug of the second plan a test publishes beside the fixture's. */
const SECOND_SLUG = "0002-second"
/** Publishes a second plan beside the fixture's, with the given packet content. */
async function secondPlan(packet: string): Promise<void> {
  await cp(join(root, `docs/plans/${FIRST_SLUG}`), join(root, `docs/plans/${SECOND_SLUG}`), {
    recursive: true,
  })
  await writeFile(join(root, `docs/plans/${SECOND_SLUG}/tasks/0101-result.md`), packet)
  await commitAll(root, `chore: add ${SECOND_SLUG}`)
}

/** Publishes a second plan whose dependency is missing, so it cannot start. */
async function blockedPlan(): Promise<void> {
  await secondPlan(
    `---\nid: result\ntitle: Create result module\nworkstream: "0002"\nkind: task\ndepends_on: []\ngated: false\ntouches: [src/result.ts]\nstatus: todo\nmerged_as: ""\n---\n# Create result module\n`,
  )
  const plan = join(root, `docs/plans/${SECOND_SLUG}/PLAN.md`)
  await writeFile(
    plan,
    (await readFile(plan, "utf8")).replace("depends_on: []", 'depends_on: ["9999-missing"]'),
  )
  await commitAll(root, `chore: block ${SECOND_SLUG}`)
}

export { blockedPlan, FIRST_SLUG, SECOND_SLUG, secondPlan }
