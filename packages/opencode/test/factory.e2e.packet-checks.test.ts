import { expect, test } from "bun:test"
import { join } from "node:path"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { parseFactoryConfig } from "@makina/core/config.ts"
import { INVOKING_SESSION_ID_KEY } from "@makina/core/externalKeys.ts"
import { runFactory } from "@makina/core/factory.ts"
import { gitOk } from "@makina/core/git.ts"
import { noop } from "@makina/core/noop.ts"
import { loadPlan } from "@makina/core/plan.ts"
import { planBlockerReport } from "@makina/core/test/developerReport.ts"
import { sh } from "@makina/core/test/execution.ts"
import { FakeApi } from "./factoryE2eFakeApi.ts"
import {
  FACTORY_TEST_TIMEOUT_MS,
  PLAN_RECORD_PATH,
  registerFactoryE2eHooks,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { verdictReply } from "./factoryE2eScripts.ts"
import { approvedCheckFixture, shellFreeWork } from "./factoryE2eTaskHelpers.ts"
import { neutralView } from "./neutralSession.ts"

registerFactoryE2eHooks()

test(
  "approved packet checks drive shell-free workers through real gates, review and landing without local gates",
  async () => {
    const root = await approvedCheckFixture()
    const planDir = join(root, PLAN_RECORD_PATH)
    const plan = await loadPlan(planDir)
    plan.relPath = PLAN_RECORD_PATH
    const api = new FakeApi({
      develop: ({ prompt }) => {
        expect(prompt).toContain("You have NO raw shell access")
        expect(prompt).toContain('"name":"focused"')
        // The developer's catalog holds the task tier alone: the plan's own
        // checks judge the combined plan tree at integration, not this task.
        expect(prompt).not.toContain('"name":"group"')
        return shellFreeWork(prompt)
      },
      review: ({ prompt }) => {
        expect(prompt).toContain("# Host task gate evidence")
        expect(prompt).toContain("Verified task:")
        expect(prompt).toContain("verified")
        expect(prompt).toContain("-> exit 0")
        // The task's own gates judge the task; the plan's gates judge the plan.
        expect(prompt).not.toContain("gate 'group' (git diff --check) -> exit 0")
        return verdictReply("ACCEPT")
      },
      integration: ({ prompt }) => {
        expect(prompt).toContain("gate 'group' (git diff --check) -> exit 0")
        expect(prompt).toContain("mathmod verified")
        expect(prompt).toContain("mathops verified")
        return verdictReply("ACCEPT")
      },
    })
    const report = await runFactory({
      api: neutralView(api),
      root,
      plan,
      config: parseFactoryConfig('base_branch="main"'),
      [INVOKING_SESSION_ID_KEY]: "fake-parent",
      toolCalling: "code-mode",
      log: noop,
    })
    expect(report).toContain("landed")
    expect(await loadCheckpoint(root, plan.slug)).toMatchObject({ phase: "landed" })
    expect(
      (await sh(root, "bun run checks/verify-mathmod.ts && bun run checks/verify-mathops.ts")).code,
    ).toBe(0)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test("a missing task-proof route refuses before workers, branches, or checkpoints", async () => {
  const h = await harness(
    "missing-proof-route",
    "true",
    {},
    { configText: 'base_branch="main"', packetProofs: false },
  )
  const head = await gitOk(h.root, ["rev-parse", "HEAD"])
  expect(await h.run()).toContain("no approved lightweight proof")
  expect(h.api.created).toEqual([])
  expect(await gitOk(h.root, ["rev-parse", "HEAD"])).toBe(head)
  expect(await loadCheckpoint(h.root, "0001-add-math-module")).toBeUndefined()
  expect(await gitOk(h.root, ["branch", "--list", "plan/*", "task/*"])).toBe("")
})

test("an explicit plan-contract blocker transfers to one architect, then one declined amendment before requiring authorized repair", async () => {
  const blocked = () =>
    planBlockerReport(
      "A 24-column frame cannot contain a 28-column sidebar and visible detail",
      ["Derived source dimensions"],
      ["Available detail columns are zero"],
    )
  let amendments = 0
  const h = await harness("terminal-plan-blocker", "git diff --check", {
    develop: blocked,
    takeover: ({ prompt }) => {
      expect(prompt).toContain("Available detail columns are zero")
      return blocked()
    },
    amendment: ({ prompt }) => {
      amendments += 1
      expect(prompt).toStartWith(
        "You are the host-authorized plan amendment architect for task add-math-functions",
      )
      expect(prompt).toContain("Available detail columns are zero")
      return "The approved frame is correct; the implementation must narrow the sidebar."
    },
  })
  const report = await h.run()
  expect(report).toContain("Plan contract blocker")
  expect(report).toContain(
    "Plan amendment not applied: the architect made no authorized plan-record change: The approved frame is correct",
  )
  expect(amendments).toBe(1)
  expect(
    h.api.created.filter((entry) => String(entry.title).startsWith("Developer:")),
  ).toHaveLength(1)
  expect(
    h.api.created.filter((entry) => String(entry.title).startsWith("Architect: 0101")),
  ).toHaveLength(1)
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  expect(checkpoint?.tasks["add-math-functions"].developerFailures).toHaveLength(2)
  expect(checkpoint?.tasks["add-math-functions"].amendmentAttempts).toBe(1)
  // A declined amendment leaves the approved revision and the plan branch untouched.
  expect(checkpoint?.planApproved).toBeUndefined()
  expect(await gitOk(h.root, ["log", "--all", "--format=%s"])).not.toContain(
    "record architect-authorized amendment",
  )
})
