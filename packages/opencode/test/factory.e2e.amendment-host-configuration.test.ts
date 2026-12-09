import { expect, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { gitOk } from "@makina/core/git.ts"
import type { AmendmentScope } from "@makina/core/planAmendmentEscalation.ts"
import { judgeStagedAmendment } from "@makina/core/planAmendmentJudge.ts"
import { planBlockerReport } from "@makina/core/test/developerReport.ts"
import type { Plan } from "@makina/core/types.ts"
import { PLAN_RECORD_PATH, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import {
  blockTask0101,
  criterionFileOf,
  recordAmendmentAuthorization,
} from "./factoryE2eProtectedHelpers.ts"

registerFactoryE2eHooks()

const SETTINGS = ".claude/settings.json"

/** The criterion with `touch` added to the touches the approved task already claims. */
async function withTouch(criterion: string, touch: string): Promise<void> {
  const text = await readFile(criterion, "utf8")
  await writeFile(criterion, text.replace("touches:\n", `touches:\n  - ${touch}\n`))
}

/** The rejection text of an amendment that leaves a pending task host configuration to change. */
const rejection = (issue: string) =>
  `the amended plan gives a pending task host configuration to change (${issue}); no factory role changes it, so leave it out of the amendment or report that a person must make that change; the amendment was discarded uncommitted`

const ISSUE = `task 'add-math-functions' touch '${SETTINGS}' is host configuration (.claude): OpenCode or Claude Code loads settings, programs or code from it, so no factory role changes it; a person makes that change`

const blocked = () => planBlockerReport("The criterion contradicts", ["Read"], ["bound"])

test("an amendment that adds a host configuration touch to a pending task is refused uncommitted", async () => {
  const h = await harness("host-configuration-amendment", "git diff --check", {
    develop: blockTask0101(blocked),
    takeover: blocked,
    amendment: async ({ prompt }) => {
      await withTouch(criterionFileOf(prompt), SETTINGS)
      await recordAmendmentAuthorization(prompt)
      return "Amended the task to change the host settings."
    },
  })
  const report = await h.run()
  expect(report).toStartWith("failed:")
  expect(h.logs).toContainEqual(expect.stringContaining(rejection(ISSUE)))
  expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.planApproved).toBeUndefined()
  const integration = join(h.root, ".makina", "factory", "0001-add-math-module", "wt", "plan")
  expect(await gitOk(integration, ["status", "--porcelain", "--", PLAN_RECORD_PATH])).toBe("")
})

/** The judge's verdict on an amendment of the committed record that adds the settings touch, over a plan `approved` as the run holds it. */
async function judged(name: string, approved: (plan: Plan) => void) {
  const h = await harness(name, "git diff --check", {}, { editPlan: approved })
  const record = join(h.root, PLAN_RECORD_PATH)
  await withTouch(join(record, "tasks", "0101-add-math-functions.md"), SETTINGS)
  await writeFile(
    join(record, "AUTHORIZATION.md"),
    "# Authorization\n\nThe task needs the touch.\n",
  )
  const scope = { deps: { plan: h.plan, config: h.config }, integrationWorktree: h.root }
  return await judgeStagedAmendment(scope as unknown as AmendmentScope, new Map())
}

test("the judge refuses a host configuration touch the approved task lacked and accepts one it had", async () => {
  expect(await judged("host-configuration-new", () => undefined)).toEqual({
    rejected: rejection(ISSUE),
  })
  const kept = await judged("host-configuration-kept", (plan) => {
    for (const task of plan.tasks) {
      task.touches = [SETTINGS, ...task.touches]
    }
  })
  expect(kept).toHaveProperty("plan")
})
