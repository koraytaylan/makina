import { expect, test } from "bun:test"
import { integrationWorktreePath, loadCheckpoint, planBranchName } from "@makina/core/checkpoint.ts"
import { buildDirectory } from "@makina/core/execution.ts"
import { pathPresent } from "@makina/core/fsPath.ts"
import { gitOk } from "@makina/core/git.ts"
import { branchHead, revParse } from "@makina/core/gitRepository.ts"
import { withEnv } from "@makina/core/test/env.ts"
import { remoteRef } from "@makina/core/test/gitRemoteFixtures.ts"
import { DELIVERY_TOKEN, DELIVERY_TOKEN_VARIABLE, deliveryHarness } from "./factoryDeliveryE2e.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"

registerFactoryE2eHooks()

const SLUG = "0001-add-math-module"
const BRANCH = planBranchName(SLUG)
const WRONG_TOKEN = "test-token-wrong"

/** The subjects of the commits up to `tip` that record the plan's completion. */
async function completionCommits(root: string, tip = BRANCH): Promise<string[]> {
  const subjects = await gitOk(root, ["log", "--format=%s", tip])
  return subjects.split("\n").filter((subject) => subject === `chore: record completion of ${SLUG}`)
}

test(
  "a plan with request delivery runs to review: its branch is on the remote and one pull request is open",
  async () => {
    const h = await deliveryHarness("delivery-review", {}, { secondTask: true })
    try {
      const base = await revParse(h.root, "HEAD")
      const report = await withEnv({ [DELIVERY_TOKEN_VARIABLE]: DELIVERY_TOKEN }, () => h.run())
      const head = await branchHead(h.root, BRANCH)
      expect(report).toStartWith(`delivered: plan ${SLUG} — 2/2 task(s) landed`)
      expect(report).toEndWith("; it lands on main when the request is merged")
      const fixture = { parent: "", root: h.root, remote: h.remote, base }
      expect(await remoteRef(fixture, `refs/heads/${BRANCH}`)).toBe(head)
      expect(h.github.pullRequest(1)).toMatchObject({ branch: BRANCH, base: "main", head })
      const checkpoint = await loadCheckpoint(h.root, SLUG)
      expect(checkpoint?.phase).toBe("review")
      expect(checkpoint?.delivery).toMatchObject({ number: 1, branch: BRANCH, head })
      // Nothing is merged: the base stays at the run's base.
      expect(await revParse(h.root, "HEAD")).toBe(checkpoint?.base ?? "")
      expect([report, ...h.logs].join("\n")).not.toContain(DELIVERY_TOKEN)
    } finally {
      await h.github.stop()
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a delivered plan keeps no checkout, and a request closed without a merge is delivered again from its branch",
  async () => {
    const h = await deliveryHarness("delivery-closed", {}, { secondTask: true })
    try {
      const run = () => withEnv({ [DELIVERY_TOKEN_VARIABLE]: DELIVERY_TOKEN }, () => h.run())
      const checkout = integrationWorktreePath(h.root, SLUG)
      await run()
      const head = await branchHead(h.root, BRANCH)
      // The request holds the work, so the run's checkout and build output are gone.
      expect(await pathPresent(checkout)).toBe(false)
      expect(await pathPresent(buildDirectory(checkout))).toBe(false)
      expect(await gitOk(h.root, ["worktree", "list", "--porcelain"])).not.toContain(checkout)
      expect(h.logs.join("\n")).toContain(`removed the plan checkout ${checkout}`)
      h.github.close(1)
      expect(await run()).toContain("was closed without being merged")
      expect(await loadCheckpoint(h.root, SLUG)).toMatchObject({ phase: "stopped" })
      // Running the plan again attaches a fresh checkout to the kept branch and redoes no task.
      const before = h.logs.length
      const report = await run()
      expect(report, h.logs.join("\n")).toStartWith(`delivered: plan ${SLUG} — 2/2 task(s) landed`)
      expect(h.logs.slice(before).join("\n")).not.toContain("developing")
      expect(await branchHead(h.root, BRANCH)).toBe(head)
      expect(h.github.pullRequest(2)).toMatchObject({ branch: BRANCH, head })
      expect(await loadCheckpoint(h.root, SLUG)).toMatchObject({
        phase: "review",
        delivery: { number: 2, head },
      })
      expect(await pathPresent(checkout)).toBe(false)
    } finally {
      await h.github.stop()
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a delivery refused by the forge stops the run, and running the plan again delivers the same completion commit",
  async () => {
    const h = await deliveryHarness("delivery-resume", {}, { secondTask: true })
    try {
      const stopped = await withEnv({ [DELIVERY_TOKEN_VARIABLE]: WRONG_TOKEN }, () => h.run())
      expect(stopped).toStartWith("stopped safely while delivering the plan; reason: ")
      expect(stopped).toContain("401")
      const completion = await branchHead(h.root, BRANCH)
      expect(await loadCheckpoint(h.root, SLUG)).toMatchObject({ phase: "stopped" })
      expect((await loadCheckpoint(h.root, SLUG))?.delivery).toBeUndefined()
      expect(() => h.github.pullRequest(1)).toThrow()
      const before = h.logs.length
      const report = await withEnv({ [DELIVERY_TOKEN_VARIABLE]: DELIVERY_TOKEN }, () => h.run())
      expect(report).toStartWith(`delivered: plan ${SLUG} — 2/2 task(s) landed`)
      // The resume redid no task and recorded completion once: the branch gained no commit.
      expect(await branchHead(h.root, BRANCH)).toBe(completion)
      expect(await completionCommits(h.root)).toHaveLength(1)
      expect(h.logs.slice(before).join("\n")).not.toContain("developing")
      expect((await loadCheckpoint(h.root, SLUG))?.delivery).toMatchObject({ head: completion })
      expect(h.github.pullRequest(1)).toMatchObject({ branch: BRANCH, head: completion })
      expect([stopped, report, ...h.logs].join("\n")).not.toContain(WRONG_TOKEN)
    } finally {
      await h.github.stop()
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a plan branch already ending in its completion commit lands locally without recording completion again",
  async () => {
    const h = await deliveryHarness("delivery-then-local", {}, { secondTask: true })
    try {
      await withEnv({ [DELIVERY_TOKEN_VARIABLE]: WRONG_TOKEN }, () => h.run())
      const completion = await branchHead(h.root, BRANCH)
      h.config.delivery = undefined
      const report = await h.run()
      expect(report).toStartWith(`completed: plan ${SLUG} — 2/2 task(s) landed`)
      expect(await loadCheckpoint(h.root, SLUG)).toMatchObject({ phase: "landed" })
      // The landing carries exactly the tree of the one completion commit the stopped run made.
      expect(await revParse(h.root, "HEAD^{tree}")).toBe(
        await revParse(h.root, `${completion}^{tree}`),
      )
      expect(await completionCommits(h.root, completion)).toHaveLength(1)
    } finally {
      await h.github.stop()
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)
