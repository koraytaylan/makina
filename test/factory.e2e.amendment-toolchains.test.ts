import { expect, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "../src/checkpoint.ts"
import { gitOk } from "../src/git.ts"
import {
  AMENDMENT_CORRECTION_PREFIX,
  PLAN_RECORD_PATH,
  registerFactoryE2eHooks,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import {
  criterionFileOf,
  declareToolchains,
  gateTheTask,
  PROTECTED_RECORD_REJECTION,
  recordAmendmentAuthorization,
  seedOwnerAuthorization,
} from "./factoryE2eProtectedHelpers.ts"
import { ACCEPT, DEVELOP, verdictReply } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

test("an amendment declaring a toolchain that resolves to no program is refused uncommitted after one correction", async () => {
  const seen: { correction?: string } = {}
  const h = await harness("amendment-toolchain", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: PROTECTED_RECORD_REJECTION,
    amendment: ({ prompt }) => {
      if (prompt.startsWith(AMENDMENT_CORRECTION_PREFIX)) {
        seen.correction = prompt
        return "Kept the toolchain declaration."
      }
      return declareToolchains(criterionFileOf(prompt), prompt, ["no-such-makina-tool"])
    },
  })
  await seedOwnerAuthorization(h.root)
  const report = await h.run()
  expect(seen.correction).toContain(
    "PLAN.md toolchains names 'no-such-makina-tool', which resolves to no program on the login PATH",
  )
  expect(report).toStartWith("failed: integration review did not close")
  expect(await gitOk(h.root, ["log", "--all", "--format=%s"])).not.toContain(
    "record architect-authorized amendment",
  )
})

test("an amendment may add a toolchain that resolves, and the amended plan carries it", async () => {
  const h = await harness("amendment-toolchain-added", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: PROTECTED_RECORD_REJECTION,
    amendment: ({ prompt }) => declareToolchains(criterionFileOf(prompt), prompt, ["git"]),
  })
  await seedOwnerAuthorization(h.root)
  await h.run()
  const amended = await gitOk(h.root, [
    "log",
    "--all",
    "-p",
    "--format=%s",
    "--grep=record architect-authorized amendment",
  ])
  expect(amended).toContain("+toolchains: [git]")
})

test("an amendment that changes the plan's runnable task set is refused uncommitted after one correction", async () => {
  const seen: { correction?: string } = {}
  const h = await harness("amendment-task-set", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: PROTECTED_RECORD_REJECTION,
    amendment: ({ prompt }) => {
      if (prompt.startsWith(AMENDMENT_CORRECTION_PREFIX)) {
        seen.correction = prompt
      }
      expect(prompt).toContain("adds, removes or renames a task, or changes which tasks are gated")
      return gateTheTask(criterionFileOf(prompt), prompt)
    },
  })
  await seedOwnerAuthorization(h.root)
  const report = await h.run()
  expect(seen.correction).toContain(
    "changed the plan's task set (newly gated task(s) add-math-functions), which only",
  )
  expect(report).toStartWith("failed: integration review did not close")
  expect(report).toContain("changed the plan's task set (newly gated task(s) add-math-functions")
  expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.planApproved).toBeUndefined()
  expect(await gitOk(h.root, ["log", "--all", "--format=%s"])).not.toContain(
    "record architect-authorized amendment",
  )
  const integration = join(h.root, ".makina", "factory", "0001-add-math-module", "wt", "plan")
  expect(await gitOk(integration, ["status", "--porcelain", "--", PLAN_RECORD_PATH])).toBe("")
})

test("a refused task-set amendment corrected in the same session is committed and the run lands", async () => {
  const h = await harness("amendment-task-set-corrected", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ({ ordinal }) => {
      if (ordinal === 1) {
        return PROTECTED_RECORD_REJECTION()
      }
      return verdictReply("ACCEPT")
    },
    amendment: async ({ prompt }) => {
      if (!prompt.startsWith(AMENDMENT_CORRECTION_PREFIX)) {
        return gateTheTask(criterionFileOf(prompt), prompt)
      }
      const criterion = criterionFileOf(prompt)
      const text = await readFile(criterion, "utf8")
      expect(text).toContain("gated: false")
      await writeFile(criterion, text.replace("- **Done when:**", "- **Done when:** amended, and"))
      await recordAmendmentAuthorization(prompt)
      return "Amended the criterion and kept the task set."
    },
  })
  await seedOwnerAuthorization(h.root)
  expect(await h.run()).toStartWith("completed:")
  expect(
    await readFile(join(h.root, PLAN_RECORD_PATH, "tasks", "0101-add-math-functions.md"), "utf8"),
  ).toContain("- **Done when:** amended, and")
})

test("an amendment that is not recorded in the authorization record is refused uncommitted", async () => {
  const h = await harness("unrecorded-plan-amendment", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: () =>
      verdictReply("REJECT", [
        {
          title: "the approved criterion needs an amendment",
          severity: "major",
          file: `${PLAN_RECORD_PATH}/tasks/0101-add-math-functions.md`,
        },
      ]),
    amendment: async ({ prompt }) => {
      const criterion = criterionFileOf(prompt)
      await writeFile(criterion, `${await readFile(criterion, "utf8")}\nWeakened criterion.\n`)
      return "Amended the criterion without recording why."
    },
  })
  await seedOwnerAuthorization(h.root)
  const report = await h.run()
  expect(report).toStartWith("failed: integration review did not close")
  expect(report).toContain(
    `changed the plan record without recording the amendment in ${PLAN_RECORD_PATH}/AUTHORIZATION.md`,
  )
  expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.planApproved).toBeUndefined()
  expect(await gitOk(h.root, ["log", "--all", "--format=%s"])).not.toContain(
    "record architect-authorized amendment",
  )
  const integration = join(h.root, ".makina", "factory", "0001-add-math-module", "wt", "plan")
  expect(await gitOk(integration, ["status", "--porcelain", "--", PLAN_RECORD_PATH])).toBe("")
  expect(
    await readFile(
      join(integration, PLAN_RECORD_PATH, "tasks", "0101-add-math-functions.md"),
      "utf8",
    ),
  ).not.toContain("Weakened criterion.")
})
