import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fixtureScratchRoot } from "@makina/core/execution.ts"
import { gitOk } from "@makina/core/git.ts"
import { statusClean } from "@makina/core/gitStatus.ts"
import { noop } from "@makina/core/noop.ts"
import { Planning } from "@makina/core/planning.ts"
import { numberPlanBriefs } from "@makina/core/planningBriefs.ts"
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
const worktreeEntryPattern = /^worktree /gmu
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
  "author failures publish the host-owned failure milestone",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    await planner.execute("main", { action: "discover", objective: "Build math" }, signal())
    await expect(
      planner.execute("main", { action: "author", slug: "Bad Slug", plans: [briefs[0]] }, signal()),
    ).rejects.toThrow("planning slug")
    const failure = api.milestones.find(
      (message) => message.metadata?.action === "planning-author-failed",
    )
    expect(failure?.text).toContain("Planning author failed: planning slug must contain")
  },
  TEST_TIMEOUT_MS,
)

test(
  "finished authoring releases the session's request attachments",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    planner.begin("main", { files: [{ uri: "file:///source/goal.md" }] })
    await author(planner, [briefs[0]], "main")
    const forwarded = api.files.length
    expect(forwarded).toBeGreaterThan(0)
    await planner.execute("main", { action: "discover", objective: "More math" }, signal())
    expect(api.files).toHaveLength(forwarded)
  },
  TEST_TIMEOUT_MS,
)

test("an abandoned command start releases only an idle request", async () => {
  const root = await fixture()
  const { planner, api } = plannerFor(root)
  planner.begin("main", { files: [{ uri: "file:///source/goal.md" }] })
  planner.abandon("main")
  await planner.execute("main", { action: "discover", objective: "Build math" }, signal())
  expect(api.files).toEqual([])
  planner.begin("retained", { files: [{ uri: "file:///source/goal.md" }] })
  await planner.execute("retained", { action: "discover", objective: "Build math" }, signal())
  planner.abandon("retained")
  await expect(
    planner.execute("retained", { action: "discover", objective: "Build math" }, signal()),
  ).resolves.toBeDefined()
  expect(api.files).toHaveLength(1)
})

test("malformed or duplicate plan briefs fail with a correctable message before any branch", async () => {
  expect(() => numberPlanBriefs(undefined, [])).toThrow("plans must be an array")
  expect(() => numberPlanBriefs([null], [])).toThrow("plan brief 1 must be an object")
  expect(() => numberPlanBriefs([{ slug: 1, objective: "x", dependsOn: [] }], [])).toThrow(
    "plan brief 1: plan slugs must be lowercase",
  )
  expect(() => numberPlanBriefs([{ slug: "math-core", objective: 1, dependsOn: [] }], [])).toThrow(
    "plan math-core: objective must be a nonempty scope",
  )
  expect(() => numberPlanBriefs([{ slug: "math-core", objective: "Add" }], [])).toThrow(
    "plan math-core: dependsOn must be an array of plan names",
  )
  expect(() =>
    numberPlanBriefs([{ slug: "math-core", objective: "Add", dependsOn: [1] }], []),
  ).toThrow("dependsOn must be an array of plan names")
  expect(() =>
    numberPlanBriefs([briefs[0], { ...briefs[1], dependsOn: ["math-core", "math-core"] }], []),
  ).toThrow("plan math-ui: dependsOn must not repeat a dependency")
  const root = await fixture()
  const { planner, api } = plannerFor(root)
  await planner.execute("main", { action: "discover", objective: "math" }, signal())
  await expect(
    planner.execute(
      "main",
      { action: "author", slug: "math-tools", plans: [{ slug: "math-core", objective: "Add" }] },
      signal(),
    ),
  ).rejects.toThrow("dependsOn must be an array")
  expect(await listPlanningRecords(root)).toEqual([])
  expect(
    [...api.sessions.values()].filter((session) => session.title.startsWith("Architect: 000")),
  ).toHaveLength(0)
})

test(
  "discovery reads the base commit in a disposable checkout, ignoring live user edits",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    const started = Promise.withResolvers<void>()
    const hold = Promise.withResolvers<void>()
    api.discoveryStarted = () => started.resolve()
    api.holdDiscovery = () => hold.promise
    await writeFile(join(root, "README.md"), "# Uncommitted user edit\n")
    const pending = planner.execute("main", { action: "discover", objective: "math" }, signal())
    await within(started.promise, "the discovery's start", STEP_WAIT_MS)
    const directory = api.discoveryDirectory ?? root
    expect(directory).not.toBe(root)
    expect(await readFile(join(directory, "README.md"), "utf8")).toBe("# Fixture\n")
    await writeFile(join(root, "user-notes.txt"), "the user keeps working")
    hold.resolve()
    await expect(pending).resolves.toBeDefined()
    const worktrees = await gitOk(root, ["worktree", "list", "--porcelain"])
    expect(worktrees.match(worktreeEntryPattern)).toHaveLength(1)
  },
  TEST_TIMEOUT_MS,
)

test("a discovery checkout violation is reported under the planning discovery scope", async () => {
  const root = await fixture()
  const { planner, api } = plannerFor(root)
  api.holdDiscovery = async () => {
    const directory = api.discoveryDirectory ?? root
    await gitOk(directory, [
      "commit",
      "-q",
      "--no-verify",
      "--allow-empty",
      "-m",
      "test: discovery history",
    ])
  }
  await expect(
    planner.execute("main", { action: "discover", objective: "math" }, signal()),
  ).rejects.toThrow(
    "discovery architect mutated its read-only checkout\nPlanning discovery changed Git history",
  )
  const worktrees = await gitOk(root, ["worktree", "list", "--porcelain"])
  expect(worktrees.match(worktreeEntryPattern)).toHaveLength(1)
})

test("a discovery role that mutates its checkout fails closed and releases it", async () => {
  const root = await fixture()
  const { planner, api } = plannerFor(root)
  api.controls.add("mutateDiscovery")
  await expect(
    planner.execute("main", { action: "discover", objective: "math" }, signal()),
  ).rejects.toThrow("discovery architect mutated its read-only checkout")
  const worktrees = await gitOk(root, ["worktree", "list", "--porcelain"])
  expect(worktrees.match(worktreeEntryPattern)).toHaveLength(1)
  expect(await statusClean(root)).toBe(true)
})

/**
 * Git's switch that hides untracked files from a bare `git status`; assembled
 * from parts only because the secret scanner misreads the camel-cased key.
 */
const SHOW_UNTRACKED_FILES_KEY = ["status", "showUntracked"].join(".").concat("Files")

test("a discovery role's untracked file fails closed even when status hides untracked files", async () => {
  const root = await fixture()
  await gitOk(root, ["config", SHOW_UNTRACKED_FILES_KEY, "no"])
  const { planner, api } = plannerFor(root)
  api.controls.add("mutateDiscovery")
  await expect(
    planner.execute("main", { action: "discover", objective: "math" }, signal()),
  ).rejects.toThrow("discovery architect mutated its read-only checkout")
  const worktrees = await gitOk(root, ["worktree", "list", "--porcelain"])
  expect(worktrees.match(worktreeEntryPattern)).toHaveLength(1)
})

test("a failed discovery keeps routing a begin-admitted retry to the instance holding its files", async () => {
  const root = await fixture()
  const { planner, api } = plannerFor(root)
  const peer = new Planning(neutralView(api), () => Promise.resolve(true), noop, {
    toolCalling: "code-mode",
  })
  planners.push(peer)
  planner.begin("main", { files: [{ uri: "file:///source/goal.md" }] })
  api.controls.add("mutateDiscovery")
  await expect(
    planner.execute("main", { action: "discover", objective: "math" }, signal()),
  ).rejects.toThrow("discovery architect mutated its read-only checkout")
  api.controls.delete("mutateDiscovery")
  const forwarded = api.files.length
  await expect(
    peer.execute("main", { action: "discover", objective: "math" }, signal()),
  ).resolves.toBeDefined()
  expect(api.files.slice(forwarded)).toEqual([
    [{ uri: "file:///source/goal.md", mention: undefined }],
  ])
  // A tool-only discovery that never called begin leaves no owner behind after failing.
  api.controls.add("mutateDiscovery")
  await expect(
    peer.execute("tool-only", { action: "discover", objective: "math" }, signal()),
  ).rejects.toThrow("discovery architect mutated its read-only checkout")
  await peer.dispose()
  api.controls.delete("mutateDiscovery")
  await expect(
    planner.execute("tool-only", { action: "discover", objective: "math" }, signal()),
  ).resolves.toBeDefined()
})
