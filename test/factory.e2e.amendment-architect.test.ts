import { expect, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "../src/checkpoint.ts"
import { gitOk, shortOid } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { sh } from "./execution.ts"
import { INTEGRATION_WORKTREE_PATH } from "./factoryE2eConflictHelpers.ts"
import { PLAN_RECORD_PATH, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import {
  amendmentState,
  criterionFileOf,
  NO_AMENDMENT,
  PROTECTED_CRITERION_REJECT,
  recordAmendmentAuthorization,
  seedOwnerAuthorization,
} from "./factoryE2eProtectedHelpers.ts"
import { ACCEPT, DEVELOP, verdictReply } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

test("an amendment architect that commits itself is discarded and refused before any host amendment", async () => {
  let pinned = ""
  const h = await harness("amendment-moved-head", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: PROTECTED_CRITERION_REJECT,
    amendment: async ({ prompt }) => {
      const checkout = join(criterionFileOf(prompt), "..", "..", "..", "..", "..")
      pinned = await revParse(checkout, "HEAD")
      await sh(checkout, "git commit -q --allow-empty -m 'chore: architect commit'")
      return "Committed the amendment myself."
    },
  })
  await seedOwnerAuthorization(h.root)
  const report = await h.run()
  expect(report).toStartWith("failed: integration review did not close")
  expect(report).toContain(`the architect moved HEAD from ${shortOid(pinned)} to `)
  expect(report).toContain(
    `only the host commits amendments, so the amendment was discarded uncommitted and the checkout restored to ${shortOid(pinned)}`,
  )
  expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.phase).toBe("failed")
  expect(await amendmentState(h.root)).toEqual(NO_AMENDMENT)
  const integration = join(h.root, INTEGRATION_WORKTREE_PATH)
  // The architect's commit is gone from the plan branch, which is back at the reviewed head.
  expect(await revParse(integration, "HEAD")).toBe(pinned)
  expect(await gitOk(integration, ["log", "--format=%s"])).not.toContain("chore: architect commit")
})

test("an amendment architect that switches the integration checkout's branch is discarded and refused", async () => {
  const h = await harness("amendment-switched-branch", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: PROTECTED_CRITERION_REJECT,
    amendment: async ({ prompt }) => {
      const criterion = criterionFileOf(prompt)
      const checkout = join(criterion, "..", "..", "..", "..", "..")
      await sh(checkout, "git switch -q -c amendment-scratch")
      await writeFile(criterion, `${await readFile(criterion, "utf8")}\nAmended criterion.\n`)
      return "Amended the criterion on my own branch."
    },
  })
  await seedOwnerAuthorization(h.root)
  const report = await h.run()
  expect(report).toStartWith("failed: integration review did not close")
  expect(report).toContain(
    "the architect switched the integration checkout from branch plan/0001-add-math-module to branch amendment-scratch; only the host moves the plan branch, so the amendment was discarded uncommitted",
  )
  const integration = join(h.root, INTEGRATION_WORKTREE_PATH)
  expect((await gitOk(integration, ["branch", "--show-current"])).trim()).toBe(
    "plan/0001-add-math-module",
  )
  expect(await gitOk(integration, ["status", "--porcelain"])).toBe("")
  expect(await amendmentState(h.root)).toEqual(NO_AMENDMENT)
})

test("an amended plan record that does not load is discarded uncommitted", async () => {
  const h = await harness("amendment-unloadable", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: PROTECTED_CRITERION_REJECT,
    amendment: async ({ prompt }) => {
      await writeFile(criterionFileOf(prompt), "no frontmatter and no task contract\n")
      await recordAmendmentAuthorization(prompt)
      return "Rewrote the criterion."
    },
  })
  await seedOwnerAuthorization(h.root)
  const report = await h.run()
  expect(report).toStartWith("failed: integration review did not close")
  expect(report).toContain("the amended plan record does not load (")
  expect(report).toContain("so the amendment was discarded uncommitted")
  expect(await amendmentState(h.root)).toEqual(NO_AMENDMENT)
})

test("an amendment architect that changes nothing blocks for authorized repair", async () => {
  const h = await harness("amendment-no-change", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: PROTECTED_CRITERION_REJECT,
    amendment: () => "The authorization does not cover this criterion; no change made.",
  })
  await seedOwnerAuthorization(h.root)
  const report = await h.run()
  expect(report).toStartWith("failed: integration review did not close")
  expect(report).toContain(
    "the architect made no authorized plan-record change: The authorization does not cover this criterion; no change made.",
  )
  expect(report).toContain("authorized stopped-run repair is required")
  expect(await amendmentState(h.root)).toEqual(NO_AMENDMENT)
})

test("a vanished amendment architect is replaced with the same finding and the amendment lands", async () => {
  let amendments = 0
  const h = await harness("amendment-lost-session", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ({ ordinal }) => {
      if (ordinal === 1) {
        return PROTECTED_CRITERION_REJECT()
      }
      return verdictReply("ACCEPT")
    },
    amendment: async ({ prompt }) => {
      amendments += 1
      if (amendments === 1) {
        throw new Error("Session.NotFoundError: amendment architect deleted")
      }
      const criterion = criterionFileOf(prompt)
      await writeFile(criterion, `${await readFile(criterion, "utf8")}\nAmended criterion.\n`)
      await recordAmendmentAuthorization(prompt)
      return "Applied the recorded amendment."
    },
  })
  await seedOwnerAuthorization(h.root)
  expect(await h.run()).toStartWith("completed:")
  expect(amendments).toBe(2)
  expect(
    h.api.created.filter((entry) => String(entry.title).startsWith("Architect: plan amendment")),
  ).toHaveLength(2)
  expect(
    h.logs.filter((line) => line.includes("starting a fresh architect with the same finding")),
  ).toHaveLength(1)
  // The restart stays inside the one amendment escalation and never spends the round budget.
  expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.integration).toMatchObject({
    amendmentAttempts: 1,
    sessionRecoveries: 0,
  })
  expect(
    await readFile(join(h.root, PLAN_RECORD_PATH, "tasks", "0101-add-math-functions.md"), "utf8"),
  ).toContain("Amended criterion.")
})

test("an amendment architect that edits outside the plan record fails closed uncommitted", async () => {
  const h = await harness("amendment-outside-record", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    // A rerun re-reviews the unchanged head through the final delta closure.
    finalIntegration: PROTECTED_CRITERION_REJECT,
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
      await writeFile(criterion, `${await readFile(criterion, "utf8")}\nAmended criterion.\n`)
      // An implementation edit smuggled in beside the authorized plan-record change.
      const checkout = join(criterion, "..", "..", "..", "..", "..")
      await writeFile(join(checkout, "src", "mathmod.ts"), "export const smuggled = true\n")
      await writeFile(join(checkout, "smuggled-evidence.txt"), "fabricated proof\n")
      return "Amended the criterion and adjusted the implementation to match."
    },
  })
  await seedOwnerAuthorization(h.root)
  const report = await h.run()
  expect(report).toStartWith("failed: integration review did not close")
  expect(report).toContain(
    "review requires a protected plan-record change (the approved criterion needs an amendment); the architect changed paths outside the plan record: src/mathmod.ts, smuggled-evidence.txt, so the amendment was discarded uncommitted",
  )
  expect(report).toContain("authorized stopped-run repair is required")
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  expect(checkpoint?.phase).toBe("failed")
  expect(checkpoint?.planApproved).toBeUndefined()
  expect(checkpoint?.integration?.amendmentAttempts).toBe(1)
  // The refused edits are discarded, so the integration checkout is clean again.
  const integration = join(h.root, INTEGRATION_WORKTREE_PATH)
  expect(await gitOk(integration, ["status", "--porcelain", "--untracked-files=all"])).toBe("")
  // The failed run's rerun is a fresh campaign whose one escalation is refused the same way.
  const rerun = await h.run()
  expect(rerun).toContain("the architect changed paths outside the plan record")
  expect(
    (await loadCheckpoint(h.root, "0001-add-math-module"))?.integration?.amendmentAttempts,
  ).toBe(1)
  const subjects = await gitOk(h.root, ["log", "--all", "--format=%s"])
  expect(subjects).not.toContain("record architect-authorized amendment")
  expect(subjects).not.toContain("chore: preserve unaccepted interrupted integration edits")
  expect(await gitOk(h.root, ["log", "--all", "--format=%H", "--", "smuggled-evidence.txt"])).toBe(
    "",
  )
  expect(await gitOk(h.root, ["log", "--all", "-G", "smuggled", "--format=%H"])).toBe("")
  expect(await readFile(join(h.root, "src", "mathmod.ts"), "utf8").catch(() => "")).not.toContain(
    "smuggled",
  )
  expect(await gitOk(h.root, ["log", "-1", "--format=%s"])).not.toStartWith("chore: land plan")
})
