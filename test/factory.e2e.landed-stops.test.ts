import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "../src/checkpoint.ts"
import { gitOk, shortOid } from "../src/git.ts"
import { sh } from "./execution.ts"
import {
  failLandedCoordinatorInterrupt,
  INTEGRATION_WORKTREE_PATH,
  lastBaseSubject,
  MERGE_COMMIT_PARENTS_LINE_FIELDS,
  PLAN_SLUG,
} from "./factoryE2eConflictHelpers.ts"
import { registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, checkoutOf, DEVELOP, verdictReply } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

test("a landed task's coordinator interrupted by a dashboard stop reports only the stop cause", async () => {
  const h = await harness("landed-coordinator-stop", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  const failed = failLandedCoordinatorInterrupt(
    h,
    () => new DOMException("coordinator interruption aborted by the stop", "AbortError"),
  )
  const report = await h.run()
  expect(failed()).toBe(true)
  expect(report).toStartWith("stopped safely: 1/2 task(s) landed")
  // Worker-pool rejections that are all stop fallout never read as a concurrent failure.
  expect(report).not.toContain("concurrent failure")
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  expect(checkpoint?.phase).toBe("stopped")
  expect(checkpoint?.stopReason).toBe("stop requested from the dashboard")
})

test("a real coordinator failure beside a dashboard stop is still named as a concurrent failure", async () => {
  const h = await harness("landed-coordinator-failure", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  const failed = failLandedCoordinatorInterrupt(
    h,
    () => new Error("host session store unavailable"),
  )
  const report = await h.run()
  expect(failed()).toBe(true)
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  expect(checkpoint?.phase).toBe("stopped")
  expect(checkpoint?.stopReason).toStartWith(
    "stop requested from the dashboard; concurrent failure: factory workers failed: cannot confirm interruption of a role session",
  )
  expect(checkpoint?.stopReason).toEndWith("host session store unavailable")
  expect(report).toContain(`reason: ${checkpoint?.stopReason};`)
})

test("a squash landing never commits force-staged local settings the plan did not change", async () => {
  const h = await harness("settings-squash", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ({ ordinal }) => {
      let choice14: "ACCEPT" | "REJECT"
      if (ordinal === 1) {
        choice14 = "REJECT"
      } else {
        choice14 = "ACCEPT"
      }
      return verdictReply(choice14)
    },
    integrationFix: () => "No edits.",
  })
  h.config.integrationReviewIterations = 1
  expect(await h.run()).toStartWith("failed: integration review")
  const settings =
    'base_branch = "main"\nconcurrency = 2\n[[gates]]\nname = "unit"\nscope = "task"\ncommand = "git diff --check"\n'
  await writeFile(join(h.root, ".makina", "factory.toml"), settings)
  await gitOk(h.root, ["add", "-f", "--", ".makina/factory.toml"])
  expect(await h.run()).toStartWith("completed:")
  const landed = await gitOk(h.root, ["show", "--name-only", "--format=%s", "HEAD"])
  expect(landed).toStartWith("chore: land plan 0001-add-math-module")
  expect(landed).toContain("src/mathmod.ts")
  expect(landed).not.toContain(".makina/factory.toml")
  expect(await gitOk(h.root, ["ls-files", "--", ".makina/factory.toml"])).toBe("")
  expect(await Bun.file(join(h.root, ".makina/factory.toml")).text()).toBe(settings)
})

test("a merge landing records the plan branch history and accepted follow-ups in a merge commit", async () => {
  const h = await harness("merge-landing", "bun run checks/verify-mathmod.ts", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: () =>
      verdictReply("REJECT", [
        { title: "typo in a comment", severity: "minor", file: "src/mathmod.ts:1" },
      ]),
  })
  h.config.landStrategy = "merge"
  const base = await gitOk(h.root, ["rev-parse", "HEAD"])
  const report = await h.run()
  expect(report).toStartWith("completed: plan 0001-add-math-module — 2/2 task(s) landed")
  expect(report).toContain("(merge)")
  const parents = (await gitOk(h.root, ["rev-list", "--parents", "-n", "1", "HEAD"]))
    .trim()
    .split(" ")
  // A true merge commit whose plan-branch parent is not already on the base line.
  expect(parents).toHaveLength(MERGE_COMMIT_PARENTS_LINE_FIELDS)
  const [, baseParent, planParent] = parents as [string, string, string]
  const isAncestor = async (ancestor: string, descendant: string): Promise<boolean> =>
    (await sh(h.root, `git merge-base --is-ancestor ${ancestor} ${descendant}`)).code === 0
  expect(await isAncestor(base.trim(), baseParent)).toBe(true)
  expect(await isAncestor(planParent, baseParent)).toBe(false)
  const message = await gitOk(h.root, ["log", "-1", "--format=%B"])
  expect(message).toStartWith("chore: merge plan 0001-add-math-module")
  expect(message).toContain(
    "Follow-ups (minor integration findings accepted at review):\n- [minor] typo in a comment (src/mathmod.ts:1)",
  )
  // The plan branch's individual task landings remain reachable through the merge.
  const history = await gitOk(h.root, ["log", "--format=%s", `${base.trim()}..HEAD`])
  expect(history.split("\n").filter(Boolean).length).toBeGreaterThan(1)
  expect((await sh(h.root, "bun run checks/verify-mathmod.ts")).code).toBe(0)
  expect((await sh(h.root, "bun run checks/verify-mathops.ts")).code).toBe(0)
  expect((await sh(h.root, "git status --porcelain")).output.trim()).toBe("")
  expect((await sh(h.root, "git branch --list 'plan/*' 'makina/*'")).output.trim()).toBe("")
  expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.phase).toBe("landed")
  const board = await Bun.file(join(h.root, "docs/plans/STATUS.md")).text()
  expect(board).toContain("| 2/2 |")
})

test("an integration fixer that switches the plan checkout to another branch fails closed and nothing lands", async () => {
  const h = await harness("fixer-switched-branch", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ({ ordinal }) => {
      if (ordinal === 1) {
        return verdictReply("REJECT", [
          { title: "missing note", severity: "major", file: "README.md" },
        ])
      }
      return verdictReply("ACCEPT")
    },
    integrationFix: async ({ prompt }) => {
      const checkout = checkoutOf(prompt)
      await sh(checkout, "git switch -q -c scratch")
      await writeFile(join(checkout, "docs", "scratch-note.md"), "Fixed on a scratch branch.\n")
      return "Fixed on my own branch."
    },
  })
  const failure = await h.run().then(
    () => undefined,
    (thrown: unknown) => thrown,
  )
  expect(failure).toBeInstanceOf(Error)
  const integration = join(h.root, INTEGRATION_WORKTREE_PATH)
  expect((failure as Error).message).toContain(
    `refused: integration checkout ${integration} is on branch scratch, not its owned branch plan/${PLAN_SLUG}; refusing to commit integration fixes`,
  )
  const checkpoint = await loadCheckpoint(h.root, PLAN_SLUG)
  expect(checkpoint?.phase).toBe("failed")
  // Nothing was committed on either branch, nothing was reviewed again, and nothing landed.
  expect(await gitOk(h.root, ["log", "--all", "--format=%s"])).not.toContain(
    "chore: address integration round",
  )
  expect(h.api.prompts.filter((text) => text.startsWith("Integration review round"))).toHaveLength(
    1,
  )
  expect(await lastBaseSubject(h.root)).not.toStartWith("chore: land plan")
})

test("an integration fixer that rewinds the plan branch fails closed instead of dropping task landings", async () => {
  const h = await harness("fixer-rewound-branch", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ({ ordinal }) => {
      if (ordinal === 1) {
        return verdictReply("REJECT", [
          { title: "missing note", severity: "major", file: "README.md" },
        ])
      }
      return verdictReply("ACCEPT")
    },
    integrationFix: async ({ prompt }) => {
      const checkout = checkoutOf(prompt)
      await sh(checkout, "git reset -q --hard HEAD~1")
      await writeFile(join(checkout, "docs", "rewound-note.md"), "Fixed after a rewind.\n")
      return "Fixed after rewinding."
    },
  })
  const failure = await h.run().then(
    () => undefined,
    (thrown: unknown) => thrown,
  )
  expect(failure).toBeInstanceOf(Error)
  expect((failure as Error).message).toContain(`rewrote plan/${PLAN_SLUG}: HEAD `)
  expect((failure as Error).message).toContain("refusing to commit integration fixes")
  expect(await gitOk(h.root, ["log", "--all", "--format=%s"])).not.toContain(
    "chore: address integration round",
  )
  expect(await lastBaseSubject(h.root)).not.toStartWith("chore: land plan")
})

test("a plan branch that moves after integration acceptance is refused before completion records or landing", async () => {
  const h = await harness("moved-after-acceptance", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  const integration = join(h.root, INTEGRATION_WORKTREE_PATH)
  const record = h.logs.push.bind(h.logs)
  let accepted = ""
  h.logs.push = (...lines: string[]): number => {
    if (lines.some((line) => line.includes("integration review accepted; landing the plan"))) {
      accepted = execFileSync("git", ["rev-parse", "HEAD"], { cwd: integration }).toString().trim()
      execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "chore: unreviewed commit"], {
        cwd: integration,
      })
    }
    return record(...lines)
  }
  const failure = await h.run().then(
    () => undefined,
    (thrown: unknown) => thrown,
  )
  expect(failure).toBeInstanceOf(Error)
  expect((failure as Error).message).toContain(
    `not the accepted ${shortOid(accepted)}; refusing to record completion; the plan branch is preserved and nothing was landed`,
  )
  expect((await loadCheckpoint(h.root, PLAN_SLUG))?.phase).toBe("failed")
  expect(await gitOk(integration, ["log", "--format=%s"])).not.toContain("chore: record completion")
  expect(await lastBaseSubject(h.root)).not.toStartWith("chore: land plan")
})
