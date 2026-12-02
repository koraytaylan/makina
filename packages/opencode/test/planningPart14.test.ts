import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fixtureScratchRoot } from "@makina/core/execution.ts"
import { gitOk } from "@makina/core/git.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { statusClean } from "@makina/core/gitStatus.ts"
import { noop } from "@makina/core/noop.ts"
import { Planning } from "@makina/core/planning.ts"
import { approvePlanningBranch } from "@makina/core/planningApproval.ts"
import { reacquire as reacquireBoundSlot } from "@makina/core/planningBound.ts"
import { createPlanningBranch } from "@makina/core/planningBranch.ts"
import { PlanningPool } from "@makina/core/planningPool.ts"
import { listPlanningRecords } from "@makina/core/planningRecords.ts"
import type { PlanningBinding } from "@makina/core/planningState.ts"
import type { PlanBrief } from "@makina/core/planningTypes.ts"
import { assignEnv, captureEnv } from "@makina/core/test/env.ts"
import { removeFixtures } from "@makina/core/test/execution.ts"
import { mathRepository } from "@makina/core/test/planFixture.ts"
import { neutralView } from "./neutralSession.ts"
import { PlanningApi } from "./planningApi.ts"
import { signal } from "./planningApiState.ts"

const TEST_TIMEOUT_MS = 30_000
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

/** The private slot hand-back of a plan owner whose nested packet authors settled. */
interface SlotBinding {
  run: { pool: PlanningPool; controller: AbortController }
  release?: () => void
  nested: number
  packets: Set<string>
  finished?: boolean
}

function reacquire(binding: SlotBinding): Promise<void> {
  return reacquireBoundSlot(binding as unknown as PlanningBinding)
}

test("a queued parent slot re-acquire never overwrites, outlives or blocks a later packet", async () => {
  plannerFor("/unused")
  const pool = new PlanningPool(1)
  const binding: SlotBinding = {
    run: { pool, controller: new AbortController() },
    nested: 0,
    packets: new Set(),
  }
  // Packet A settled while another role held the only slot, so its re-acquire queues.
  const holder = await pool.acquire(signal())
  const queuedA = reacquire(binding)
  // Packet B starts meanwhile: it suspends the parent and queues for its own author slot.
  binding.nested = 1
  const packetB = pool.acquire(signal())
  holder()
  await queuedA
  expect(binding.release).toBeUndefined()
  const releaseB = await packetB
  binding.nested = 0
  releaseB()
  // B's re-acquire now holds the parent slot; a racing duplicate grant is handed back.
  await reacquire(binding)
  const parentSlot = binding.release
  expect(parentSlot).toBeDefined()
  const duplicate = reacquire(binding)
  parentSlot?.()
  await duplicate
  expect(binding.release).toBe(parentSlot)
  // Once the parent finished, a late grant is released instead of assigned to it.
  binding.release = undefined
  binding.finished = true
  await reacquire(binding)
  expect(binding.release).toBeUndefined()
  const later = await pool.acquire(signal())
  later()
})

test(
  "approval refuses a base rewritten below the planning baseline instead of re-landing dropped commits",
  async () => {
    const root = await fixture()
    await writeFile(join(root, "collateral.txt"), "dropped by the user\n")
    await gitOk(root, ["add", "collateral.txt"])
    await gitOk(root, ["commit", "-qm", "feat: collateral change"])
    const { planner } = plannerFor(root)
    const result = (await author(planner, [briefs[0]])) as { branch: string }
    await gitOk(root, ["reset", "-q", "--hard", "HEAD~1"])
    const before = await revParse(root, "HEAD")
    await expect(approvePlanningBranch(root, result.branch)).rejects.toThrow(
      "configured base branch no longer contains the planning baseline",
    )
    expect(await revParse(root, "HEAD")).toBe(before)
    expect(await statusClean(root)).toBe(true)
    expect(await Bun.file(join(root, "collateral.txt")).exists()).toBe(false)
    expect((await listPlanningRecords(root))[0].approvedOid).toBeUndefined()
  },
  TEST_TIMEOUT_MS,
)

test("plan numbering fails closed when the base tree cannot be listed", async () => {
  const root = await fixture()
  await mkdir(join(root, "docs", "plans", "0001-published"), { recursive: true })
  await writeFile(join(root, "docs", "plans", "0001-published", "PLAN.md"), "# Published\n")
  await gitOk(root, ["add", "docs"])
  await gitOk(root, ["commit", "-qm", "docs: publish a plan"])
  const record = await createPlanningBranch(root, "numbering", "main", [briefs[0]])
  expect(record.plans.map((plan) => plan.slug)).toEqual(["0002-math-core"])
  // A missing tree object is a real Git failure, never an empty plans directory.
  const tree = (await gitOk(root, ["rev-parse", "HEAD:docs/plans"])).trim()
  await rm(join(root, ".git", "objects", tree.slice(0, 2), tree.slice(2)), { force: true })
  await expect(createPlanningBranch(root, "broken", "main", [briefs[0]])).rejects.toThrow()
  expect(await gitOk(root, ["branch", "--list", "plans/broken"])).toBe("")
})

test("discovery hands the caller's signal to the self-bounded model lookup and keeps its error", async () => {
  const root = await fixture()
  const caller = signal()
  const received: (AbortSignal | undefined)[] = []
  const outage = new Error("model catalog lookup failed: host down")
  const failing = new Planning(
    neutralView(new PlanningApi(root)),
    (_model, _root, lookupSignal) => {
      received.push(lookupSignal)
      return Promise.reject(outage)
    },
    noop,
    { toolCalling: "code-mode" },
  )
  planners.push(failing)
  // The injected lookup owns its host-request bound; planning adds no second timer
  // whose message could race it, and the lookup's own failure surfaces unchanged.
  await expect(
    failing.execute("main", { action: "discover", objective: "math" }, caller),
  ).rejects.toBe(outage)
  expect(received.length).toBeGreaterThan(0)
  for (const lookupSignal of received) {
    expect(lookupSignal).toBe(caller)
  }
  expect(await listPlanningRecords(root)).toEqual([])
})

test("discovery looks up each distinct role model once before any branch exists", async () => {
  const root = await fixture()
  const lookups = async (configured: Planning): Promise<void> => {
    await configured.execute(
      crypto.randomUUID(),
      { action: "discover", objective: "math" },
      signal(),
    )
  }
  const distinct: string[] = []
  // Both roles are pinned, so the invoking chat's missing selection must not refuse discovery.
  const unselected = new PlanningApi(root)
  const sessionInfo = unselected.get.bind(unselected)
  unselected.get = async (input) => {
    const { model: _selection, ...info } = await sessionInfo(input)
    return info
  }
  const separate = new Planning(
    neutralView(unselected),
    (model) => {
      distinct.push(model)
      return Promise.resolve(true)
    },
    noop,
    { toolCalling: "code-mode" },
  )
  planners.push(separate)
  await lookups(separate)
  expect(distinct).toHaveLength(2)
  expect(new Set(distinct)).toEqual(new Set(["test/architect#high", "test/reviewer#medium"]))
  // Without role overrides both roles use the invoking chat's model: one lookup, not two.
  const plain = await fixture()
  await writeFile(join(plain, ".makina", "factory.toml"), 'base_branch = "main"\nconcurrency = 1\n')
  await gitOk(plain, ["commit", "-qam", "chore: drop role overrides"])
  const shared: string[] = []
  const inherited = new Planning(
    neutralView(new PlanningApi(plain)),
    (model) => {
      shared.push(model)
      return Promise.resolve(true)
    },
    noop,
    { toolCalling: "code-mode" },
  )
  planners.push(inherited)
  await lookups(inherited)
  expect(shared).toHaveLength(1)
  expect(shared[0]).toStartWith("test/main")
})

test(
  "approval refuses a recorded landing that the base branch no longer reaches",
  async () => {
    const root = await fixture()
    await author(plannerFor(root).planner, [briefs[0]])
    await approvePlanningBranch(root, "math-tools")
    const [record] = await listPlanningRecords(root)
    await gitOk(root, ["reset", "-q", "--hard", `${record.approvedOid}~1`])
    const before = await revParse(root, "refs/heads/main")
    await expect(approvePlanningBranch(root, "math-tools")).rejects.toThrow(
      "previous approval is no longer reachable from the configured base branch",
    )
    expect(await revParse(root, "refs/heads/main")).toBe(before)
    expect((await listPlanningRecords(root))[0].approvedOid).toBe(record.approvedOid)
  },
  TEST_TIMEOUT_MS,
)
