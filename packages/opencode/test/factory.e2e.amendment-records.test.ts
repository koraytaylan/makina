import { expect, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { gitOk } from "@makina/core/git.ts"
import { planBlockerReport } from "@makina/core/test/developerReport.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import {
  AUTHORIZATION_PATH,
  MATHMOD_TS,
  PLAN_RECORD_PATH,
  registerFactoryE2eHooks,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import {
  blockTask0101,
  criterionFileOf,
  declareToolchains,
  recordAmendmentAuthorization,
  seedOwnerAuthorization,
} from "./factoryE2eProtectedHelpers.ts"
import { ACCEPT, checkoutOf, devWork } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

/** Repeats of a 15-character sentence that take a task body past the 8000-character junior bound. */
const OUTGROWN_BODY_REPEATS = 600

/** The amendment escalations the budget test gives its task. */
const AMENDMENT_BUDGET = 2

test("an amendment that only adds a toolchain leaves the task its contract amendment", async () => {
  const amendedCriterion = "the architect-amended mathmod criterion holds"
  let amendments = 0
  const blocker = () =>
    planBlockerReport("The approved contract blocks the task", ["Measured"], ["bound 5 < 7"])
  const h = await harness("task-toolchain-amendment", "git diff --check", {
    develop: blockTask0101(blocker),
    takeover: ({ prompt, ordinal }) => {
      if (ordinal <= 2) {
        return blocker()
      }
      return devWork(prompt)
    },
    amendment: async ({ prompt }) => {
      amendments += 1
      const criterion = criterionFileOf(prompt)
      if (amendments === 1) {
        return declareToolchains(criterion, prompt, ["git"])
      }
      await writeFile(
        criterion,
        (await readFile(criterion, "utf8")).replace(
          "- **Done when:**",
          `- **Done when:** ${amendedCriterion}, and`,
        ),
      )
      await recordAmendmentAuthorization(prompt)
      return "Amended the contradictory criterion and recorded why."
    },
    review: ACCEPT,
  })
  expect(await h.run()).toStartWith("completed:")
  expect(amendments).toBe(2)
  expect(h.logs).toContainEqual(
    expect.stringContaining(
      "the amendment only added toolchains, so the task keeps its contract amendment",
    ),
  )
})

test("a plan blocker past the task's amendment budget fails the task instead of amending again", async () => {
  let amendments = 0
  const h = await harness("repeated-task-amendment", "git diff --check", {
    develop: blockTask0101(() =>
      planBlockerReport("The criterion contradicts", ["Read"], ["bound"]),
    ),
    takeover: () =>
      planBlockerReport("The amended criterion still contradicts", ["Read"], ["bound"]),
    amendment: async ({ prompt }) => {
      amendments += 1
      const criterion = criterionFileOf(prompt)
      await writeFile(criterion, `${await readFile(criterion, "utf8")}\nAmendment ${amendments}.\n`)
      await recordAmendmentAuthorization(prompt)
      return "Amended the criterion and recorded why."
    },
  })
  h.config.taskAmendments = AMENDMENT_BUDGET
  const report = await h.run()
  expect(report).toContain(
    `Plan amendment not applied: the task already spent its ${AMENDMENT_BUDGET} architect-authorized amendment escalations`,
  )
  expect(amendments).toBe(AMENDMENT_BUDGET)
  expect(
    (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks["add-math-functions"]
      .amendmentAttempts,
  ).toBe(AMENDMENT_BUDGET)
})

test("an amendment that conflicts with the task's own record edits adopts the approved record", async () => {
  const h = await harness("conflicting-task-amendment", "git diff --check", {
    develop: blockTask0101(() =>
      planBlockerReport("The task needs one more file", ["Read"], ["touches"]),
    ),
    takeover: ({ prompt, ordinal }) => {
      if (ordinal === 1) {
        return planBlockerReport("The task still needs one more file", ["Read"], ["touches"])
      }
      return devWork(prompt)
    },
    amendment: async ({ prompt }) => {
      const criterion = criterionFileOf(prompt)
      // The added touch abuts the status line the task branch already rewrote.
      await writeFile(
        criterion,
        (await readFile(criterion, "utf8")).replace(
          "  - .gate-magic\n",
          "  - .gate-magic\n  - src/mathmod-extra.ts\n",
        ),
      )
      await recordAmendmentAuthorization(prompt)
      return "Widened the touches and recorded why."
    },
    review: ACCEPT,
  })
  expect(await h.run()).toStartWith("completed:")
  expect(
    await readFile(join(h.root, PLAN_RECORD_PATH, "tasks", "0101-add-math-functions.md"), "utf8"),
  ).toContain("  - src/mathmod-extra.ts\n")
})

test("an amendment the task branch cannot merge outside the plan record adopts the record and leaves the conflict to the landing", async () => {
  let blocked = false
  const h = await harness(
    "foreign-conflict-task-amendment",
    "git diff --check",
    {
      develop: ({ prompt }) => {
        if (prompt.includes("# Task 0102-")) {
          return planBlockerReport("The negate criterion contradicts", ["Read"], ["bound"])
        }
        return devWork(prompt)
      },
      resolve: async ({ prompt }) => {
        await writeFile(join(checkoutOf(prompt), "src", "mathmod.ts"), MATHMOD_TS)
        return "Resolved the conflict. Files: src/mathmod.ts."
      },
      takeover: async ({ prompt }) => {
        if (blocked) {
          return devWork(prompt)
        }
        blocked = true
        // The architect's preserved work collides with the module task 0101 lands meanwhile.
        await mkdir(join(checkoutOf(prompt), "src"), { recursive: true })
        await writeFile(join(checkoutOf(prompt), "src", "mathmod.ts"), "export const clash = 1\n")
        const landed = await pollUntil(
          () => h.logs.some((line) => line.includes("add-math-functions landed")),
          { attempts: 400, intervalMs: 25 },
        )
        if (!landed) {
          throw new Error("task 0101 never landed")
        }
        return planBlockerReport("The negate criterion still contradicts", ["Read"], ["bound"])
      },
      amendment: async ({ prompt }) => {
        const criterion = join(criterionFileOf(prompt), "..", "0102-add-negate-function.md")
        await writeFile(criterion, `${await readFile(criterion, "utf8")}\nAmended criterion.\n`)
        await recordAmendmentAuthorization(prompt)
        return "Amended the negate criterion and recorded why."
      },
      review: ACCEPT,
    },
    { secondTask: true, independent: true, configText: `base_branch = "main"\nconcurrency = 2\n` },
  )
  const report = await h.run()
  expect(report).not.toContain("could not adopt")
  expect(report).toStartWith("completed:")
  expect(
    await readFile(join(h.root, PLAN_RECORD_PATH, "tasks", "0102-add-negate-function.md"), "utf8"),
  ).toContain("Amended criterion.")
  expect(await gitOk(h.root, ["status", "--porcelain"])).toBe("")
})

test("an amendment whose Done when names a command no approved check runs is refused uncommitted", async () => {
  const h = await harness("unprovable-task-amendment", "git diff --check", {
    develop: blockTask0101(() =>
      planBlockerReport("The criterion contradicts", ["Read"], ["bound"]),
    ),
    takeover: () => planBlockerReport("The criterion still contradicts", ["Read"], ["bound"]),
    amendment: async ({ prompt }) => {
      const criterion = criterionFileOf(prompt)
      await writeFile(
        criterion,
        (await readFile(criterion, "utf8")).replace(
          "- **Done when:**",
          "- **Done when:** `git log --oneline` exits 0, and",
        ),
      )
      await declareToolchains(criterion, prompt, ["git"])
      return "Amended the criterion to a proof nobody can run."
    },
  })
  const report = await h.run()
  expect(report).toStartWith("failed:")
  expect(h.logs).toContainEqual(
    expect.stringContaining(
      "the amended plan names a proof the host cannot run (task 'add-math-functions': the Done when names `git log --oneline`, which no approved check runs",
    ),
  )
  expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.planApproved).toBeUndefined()
  const integration = join(h.root, ".makina", "factory", "0001-add-math-module", "wt", "plan")
  expect(await gitOk(integration, ["status", "--porcelain", "--", PLAN_RECORD_PATH])).toBe("")
})

test("an amendment that leaves a pending task past the junior-task bounds is refused uncommitted", async () => {
  const h = await harness("outgrown-task-amendment", "git diff --check", {
    develop: blockTask0101(() =>
      planBlockerReport("The criterion contradicts", ["Read"], ["bound"]),
    ),
    takeover: () => planBlockerReport("The criterion still contradicts", ["Read"], ["bound"]),
    amendment: async ({ prompt }) => {
      const criterion = criterionFileOf(prompt)
      await writeFile(
        criterion,
        `${await readFile(criterion, "utf8")}\n${"Amended prose. ".repeat(OUTGROWN_BODY_REPEATS)}\n`,
      )
      await recordAmendmentAuthorization(prompt)
      return "Amended the criterion at great length."
    },
  })
  const report = await h.run()
  expect(report).toStartWith("failed:")
  expect(h.logs).toContainEqual(
    expect.stringContaining(
      "the amended plan leaves a pending task past the junior-task bounds a resume of this run is admitted against (task 'add-math-functions' body is",
    ),
  )
  expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.planApproved).toBeUndefined()
  const integration = join(h.root, ".makina", "factory", "0001-add-math-module", "wt", "plan")
  expect(await gitOk(integration, ["status", "--porcelain", "--", PLAN_RECORD_PATH])).toBe("")
})

test("an amendment whose authorization record is left blank is refused uncommitted", async () => {
  const h = await harness("blank-task-amendment", "git diff --check", {
    develop: blockTask0101(() =>
      planBlockerReport("The criterion contradicts", ["Read"], ["bound"]),
    ),
    takeover: () => planBlockerReport("The criterion still contradicts", ["Read"], ["bound"]),
    amendment: async ({ prompt }) => {
      const path = AUTHORIZATION_PATH.exec(prompt)?.groups?.path
      if (!path) {
        throw new Error("amendment packet did not name the authorization record")
      }
      const criterion = criterionFileOf(prompt)
      await writeFile(criterion, `${await readFile(criterion, "utf8")}\nWeakened criterion.\n`)
      await writeFile(path, "  \n")
      return "Amended with a blank record."
    },
  })
  await seedOwnerAuthorization(h.root)
  const report = await h.run()
  expect(report).toContain(
    `Plan amendment not applied: the architect left the authorization record ${PLAN_RECORD_PATH}/AUTHORIZATION.md blank or removed`,
  )
  expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.planApproved).toBeUndefined()
  const integration = join(h.root, ".makina", "factory", "0001-add-math-module", "wt", "plan")
  expect(await gitOk(integration, ["status", "--porcelain", "--", PLAN_RECORD_PATH])).toBe("")
})

test("a task plan amendment that is not recorded is refused uncommitted and fails the task", async () => {
  const h = await harness("unrecorded-task-amendment", "git diff --check", {
    develop: blockTask0101(() =>
      planBlockerReport("The criterion contradicts", ["Read"], ["bound"]),
    ),
    takeover: () => planBlockerReport("The criterion still contradicts", ["Read"], ["bound"]),
    amendment: async ({ prompt }) => {
      const criterion = criterionFileOf(prompt)
      await writeFile(criterion, `${await readFile(criterion, "utf8")}\nWeakened criterion.\n`)
      return "Weakened the criterion without recording why."
    },
  })
  const report = await h.run()
  expect(report).toContain(
    `Plan amendment not applied: the architect changed the plan record without recording the amendment in ${PLAN_RECORD_PATH}/AUTHORIZATION.md`,
  )
  expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.planApproved).toBeUndefined()
  const integration = join(h.root, ".makina", "factory", "0001-add-math-module", "wt", "plan")
  expect(await gitOk(integration, ["status", "--porcelain", "--", PLAN_RECORD_PATH])).toBe("")
  expect(
    await readFile(
      join(integration, PLAN_RECORD_PATH, "tasks", "0101-add-math-functions.md"),
      "utf8",
    ),
  ).not.toContain("Weakened criterion.")
})
