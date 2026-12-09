import { afterEach, beforeEach, expect, test } from "bun:test"
import { lstat, mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { buildDirectory, executionEnvironment, fixtureScratchRoot } from "@makina/core/execution.ts"
import { gitOk } from "@makina/core/git.ts"
import { statusClean } from "@makina/core/gitStatus.ts"
import { serializedWorktree } from "@makina/core/gitWorktree.ts"
import { ignoreRejection, noop } from "@makina/core/noop.ts"
import { Planning } from "@makina/core/planning.ts"
import { approvePlanningBatches, selectApprovalBatches } from "@makina/core/planningApproval.ts"
import { withApprovalCheckout } from "@makina/core/planningApprovalChecks.ts"
import { listPlanningRecords } from "@makina/core/planningRecords.ts"
import type { PlanBrief } from "@makina/core/planningTypes.ts"
import { assignEnv, captureEnv } from "@makina/core/test/env.ts"
import { removeFixtures } from "@makina/core/test/execution.ts"
import { mathRepository } from "@makina/core/test/planFixture.ts"
import { STEP_WAIT_MS, within } from "@makina/core/test/timing.ts"
import { neutralView } from "./neutralSession.ts"
import { PlanningApi } from "./planningApi.ts"
import { signal } from "./planningApiState.ts"

const TEST_TIMEOUT_MS = 30_000
/** Long enough for an unserialized worktree add to have started running the approval work. */
const SERIALIZATION_OBSERVATION_MS = 200
const roots: string[] = []
const planners: Planning[] = []
const briefs: PlanBrief[] = [
  { slug: "math-core", objective: "Provide integer addition", dependsOn: [] },
  { slug: "math-ui", objective: "Display the addition result", dependsOn: ["math-core"] },
]

const restoreEnv = captureEnv(["XDG_STATE_HOME"])
let stateHome = ""

// Planning worktrees, records and approval locks live under a private state home, never the user's.
// Resolved so worktree path checks hold behind a symlinked fixture root.
beforeEach(async () => {
  await mkdir(fixtureScratchRoot(), { recursive: true })
  stateHome = await realpath(await mkdtemp(join(fixtureScratchRoot(), "planning-state-")))
  assignEnv("XDG_STATE_HOME", stateHome)
})

afterEach(async () => {
  await Promise.all(planners.splice(0).map((planner) => planner.dispose()))
  // Walking the state home also removes its planning worktrees' build directories.
  await removeFixtures([...roots.splice(0), stateHome])
  restoreEnv()
})

async function fixture(concurrency = 1): Promise<string> {
  await mkdir(fixtureScratchRoot(), { recursive: true })
  const root = await mkdtemp(join(fixtureScratchRoot(), "planning-test-"))
  roots.push(root)
  await mathRepository(
    root,
    `base_branch = "main"\nconcurrency = ${concurrency}\n[models]\narchitect = "test/architect#high"\nreviewer = "test/reviewer#medium"\n[caps]\nplan_critic_iterations = 2\nintegration_review_iterations = 2\n`,
  )
  return root
}

function plannerFor(root: string): { api: PlanningApi; planner: Planning } {
  const api = new PlanningApi(root)
  const planner = new Planning(neutralView(api), () => Promise.resolve(true), noop, {
    toolCalling: "code-mode",
  })
  api.planner = planner
  planners.push(planner)
  return { api, planner }
}

async function author(
  planner: Planning,
  plans = briefs,
  sessionId: string = crypto.randomUUID(),
): Promise<unknown> {
  await planner.execute(sessionId, { action: "discover", objective: "Build math" }, signal())
  return planner.execute(sessionId, { action: "author", slug: "math-tools", plans }, signal())
}

test(
  "planning worktree registration and packet commits never run repository hooks",
  async () => {
    const root = await fixture()
    const hooks = join(root, "..", `${crypto.randomUUID()}-hooks`)
    roots.push(hooks)
    await mkdir(hooks)
    // A rejecting pre-commit hook would fail every host commit; a post-checkout hook would
    // dirty the planning worktree.
    await writeFile(join(hooks, "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
    await writeFile(join(hooks, "post-checkout"), "#!/bin/sh\ntouch hook-provisioned\n", {
      mode: 0o755,
    })
    await gitOk(root, ["config", "core.hooksPath", hooks])
    const { planner } = plannerFor(root)
    const result = (await author(planner)) as { branch: string; reviewedCommit: string }
    expect(result.branch).toBe("plans/math-tools")
    const [record] = await listPlanningRecords(root)
    expect(record.readyOid).toBe(result.reviewedCommit)
    expect(await Bun.file(join(record.directory, "hook-provisioned")).exists()).toBe(false)
    expect(await statusClean(record.directory)).toBe(true)
    const authored = await gitOk(record.directory, [
      "ls-tree",
      "-r",
      "--name-only",
      result.reviewedCommit,
      "--",
      "docs/plans/0001-math-core/tasks",
    ])
    expect(authored.trim()).not.toBe("")
  },
  TEST_TIMEOUT_MS,
)

test(
  "approval checkouts never see hook-provisioned files and a failed add leaves nothing registered",
  async () => {
    const root = await fixture()
    const hooks = join(root, "..", `${crypto.randomUUID()}-hooks`)
    roots.push(hooks)
    await mkdir(hooks)
    await writeFile(join(hooks, "post-checkout"), "#!/bin/sh\ntouch hook-provisioned\n", {
      mode: 0o755,
    })
    await gitOk(root, ["config", "core.hooksPath", hooks])
    const hooked = await withApprovalCheckout(root, "HEAD", noop, (directory) =>
      Bun.file(join(directory, "hook-provisioned")).exists(),
    )
    expect(hooked).toBe(false)
    const registered = () => gitOk(root, ["worktree", "list", "--porcelain"])
    const before = await registered()
    await expect(
      withApprovalCheckout(root, "refs/heads/absent", noop, () => Promise.resolve()),
    ).rejects.toThrow()
    expect(await registered()).toBe(before)
    expect(before).not.toContain("approval")
  },
  TEST_TIMEOUT_MS,
)

test(
  "approval checkouts delete their build output and never mask the outcome with cleanup",
  async () => {
    const root = await fixture()
    const messages: string[] = []
    const log = (message: string): void => {
      messages.push(message)
    }
    let built = ""
    const value = await withApprovalCheckout(root, "HEAD", log, async (directory) => {
      const environment = await executionEnvironment(directory)
      await environment.dispose()
      built = buildDirectory(directory)
      expect((await lstat(built)).isDirectory()).toBe(true)
      return "proved"
    })
    expect(value).toBe("proved")
    await expect(lstat(built)).rejects.toThrow("ENOENT")
    expect(messages).toEqual([])
    await expect(
      withApprovalCheckout(root, "HEAD", log, async (directory) => {
        built = buildDirectory(directory)
        await executionEnvironment(directory)
        // Unregister the checkout so the host's own removal fails during cleanup.
        await gitOk(root, ["worktree", "remove", "--force", directory])
        throw new Error("witness failed")
      }),
    ).rejects.toThrow("witness failed")
    expect(messages.some((message) => message.includes("could not remove worktree"))).toBe(true)
    await expect(lstat(built)).rejects.toThrow("ENOENT")
    expect(await gitOk(root, ["worktree", "list", "--porcelain"])).not.toContain("approval")
    messages.length = 0
    expect(
      await withApprovalCheckout(root, "HEAD", log, async (directory) => {
        await gitOk(root, ["worktree", "remove", "--force", directory])
        return "landed"
      }),
    ).toBe("landed")
    expect(messages.some((message) => message.includes("could not remove worktree"))).toBe(true)
  },
  TEST_TIMEOUT_MS,
)

test(
  "approval checkouts register and remove their worktree in series with other checkouts",
  async () => {
    const root = await fixture()
    const order: string[] = []
    const earlier = Promise.withResolvers<void>()
    const pendingAdd = serializedWorktree(() => earlier.promise)
    const queuedStarted = Promise.withResolvers<void>()
    const queuedRelease = Promise.withResolvers<void>()
    let listedDuringQueued = ""
    const approval = withApprovalCheckout(root, "HEAD", noop, (directory) => {
      order.push("work")
      // A mutation queued while the approval runs must finish before its removal.
      ignoreRejection(
        serializedWorktree(async () => {
          order.push("queued mutation")
          queuedStarted.resolve()
          await queuedRelease.promise
          listedDuringQueued = await gitOk(root, ["worktree", "list", "--porcelain"])
        }),
      )
      return Promise.resolve(directory)
    })
    // Registration waits behind the earlier mutation instead of racing it.
    await Bun.sleep(SERIALIZATION_OBSERVATION_MS)
    expect(order).toEqual([])
    earlier.resolve()
    await pendingAdd
    await within(queuedStarted.promise, "the queued mutation's start", STEP_WAIT_MS)
    expect(order).toEqual(["work", "queued mutation"])
    queuedRelease.resolve()
    const checkout = await approval
    expect(listedDuringQueued).toContain(checkout)
    expect(await gitOk(root, ["worktree", "list", "--porcelain"])).not.toContain(checkout)
  },
  TEST_TIMEOUT_MS,
)

test(
  "a reviewer mutation observed after its role settles fails the run instead of re-authoring",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add("mutateReviewOnInterrupt")
    await expect(author(planner, [briefs[0]])).rejects.toThrow(
      "planning reviewer mutated its read-only review scope",
    )
    expect(api.controls.has("mutateReviewOnInterrupt")).toBe(false)
    const titles = [...api.sessions.values()].map((session) => session.title)
    // No further architect pass may commit the reviewer's unauthorized edit.
    expect(titles.filter((title) => title.startsWith("Architect: 0001-math-core "))).toHaveLength(1)
    expect((await listPlanningRecords(root))[0].readyOid).toBeUndefined()
  },
  TEST_TIMEOUT_MS,
)

test(
  "approval with no argument lands every pending batch, and a refusal after a landing stops the rest",
  async () => {
    const root = await fixture()
    await author(plannerFor(root).planner, [briefs[0]])
    await author(plannerFor(root).planner, [
      { slug: "math-ui", objective: "Display the addition result", dependsOn: ["0001-math-core"] },
    ])
    const [first, second] = selectApprovalBatches(await listPlanningRecords(root), "")
    expect(first.branch).toBe("plans/math-tools")
    expect(second.branch).toBe("plans/math-tools-2")
    const published: string[] = []
    let halted = false
    const stopped = await approvePlanningBatches(
      root,
      [first, { ...second, branch: "plans/missing" }],
      {
        published: (slugs) => published.push(...slugs),
        halted: () => {
          halted = true
        },
      },
    )
    // Only the batch that landed publishes plans, and the run says a later batch ended it.
    expect(published).toEqual(["0001-math-core"])
    expect(halted).toBe(true)
    expect(stopped).toContain("Approved plans/math-tools: squash-merged 1 plan(s)")
    expect(stopped).toContain(
      "Stopped at plans/missing: no planning batch matches 'plans/missing';",
    )
    expect(stopped).toContain("it and 0 later batch(es) remain unapproved.")
    const afterStop = await listPlanningRecords(root)
    expect(afterStop.filter((record) => record.approvedOid).map((record) => record.branch)).toEqual(
      ["plans/math-tools"],
    )
    await expect(
      approvePlanningBatches(root, [{ ...second, branch: "plans/missing" }]),
    ).rejects.toThrow("no planning batch matches 'plans/missing'")
    const landed = await approvePlanningBatches(root, selectApprovalBatches(afterStop, ""))
    expect(landed).toContain("Approved plans/math-tools-2: squash-merged 1 plan(s)")
    expect(
      (await listPlanningRecords(root)).every((record) => record.approvedOid !== undefined),
    ).toBe(true)
    expect(await statusClean(root)).toBe(true)
  },
  TEST_TIMEOUT_MS * 2,
)
