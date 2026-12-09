import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, realpath } from "node:fs/promises"
import { join } from "node:path"
import { fixtureScratchRoot } from "@makina/core/execution.ts"
import { noop } from "@makina/core/noop.ts"
import { Planning } from "@makina/core/planning.ts"
import { PlanningPool } from "@makina/core/planningPool.ts"
import { listPlanningRecords } from "@makina/core/planningRecords.ts"
import type { PlanBrief } from "@makina/core/planningTypes.ts"
import { assignEnv, captureEnv } from "@makina/core/test/env.ts"
import { removeFixtures } from "@makina/core/test/execution.ts"
import { mathRepository } from "@makina/core/test/planFixture.ts"
import { STEP_WAIT_MS, within } from "@makina/core/test/timing.ts"
import { LocationShapeApi } from "./locationShapeApi.ts"
import { neutralView } from "./neutralSession.ts"
import { PlanningApi } from "./planningApi.ts"
import { signal } from "./planningApiState.ts"

const TEST_TIMEOUT_MS = 30_000
/** The complete refusal for a factory.toml-pinned planning model the host catalog does not offer. */
const UNAVAILABLE_PLANNING_MODEL =
  /^refused: factory\.toml models\.(?:architect|reviewer) = "[^"]+" is not an available model in this opencode — fix or remove it; the factory never substitutes a model on its own$/u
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
  "format correction preserves rejection evidence through real author correction and independent acceptance",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add("missingFindingsField")
    api.controls.add("rejectPlanOnce")
    await author(planner, [briefs[0]])
    expect((await listPlanningRecords(root))[0].readyOid).toBeDefined()
    expect(api.prompts.some((text) => text.includes('Feedback for this pass: [{"severity"'))).toBe(
      true,
    )
    expect(
      [...api.sessions.values()].filter((session) => session.title.startsWith("Architect: 000")),
    ).toHaveLength(2)
  },
  TEST_TIMEOUT_MS,
)

test.each([
  { modes: ["malformedReview"] },
  { modes: ["missingFindingsField", "changeReviewDecision", "failReview"] },
  { modes: ["repairableReview", "mutateCorrection"] },
  { modes: ["ambiguousReview"] },
  { modes: ["rawRejectionReview", "changeReviewDecision"] },
])(
  "unsafe or persistently malformed correction %j remains blocked and bounded",
  async ({ modes }) => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    for (const mode of modes) {
      api.controls.add(mode)
    }
    await expect(author(planner, [briefs[0]])).rejects.toThrow()
    expect((await listPlanningRecords(root))[0].readyOid).toBeUndefined()
    const reviewers = [...api.sessions.values()].filter((session) =>
      session.title.startsWith("Architect review:"),
    )
    expect(reviewers).toHaveLength(1)
    expect(
      reviewers[0].messages.filter((message) => (message as { type?: string }).type === "user"),
    ).toHaveLength(2)
    expect(
      [...api.sessions.values()].filter((session) => session.title.startsWith("Architect: 000")),
    ).toHaveLength(1)
  },
)

test(
  "cancelling a format correction cleans up its original reviewer and never marks the batch ready",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add("repairableReview")
    const started = Promise.withResolvers<void>()
    const hold = Promise.withResolvers<void>()
    api.correctionStarted = () => started.resolve()
    api.holdCorrection = () => hold.promise
    const controller = new AbortController()
    await planner.execute("main", { action: "discover", objective: "math" }, signal())
    const pending = planner.execute(
      "main",
      { action: "author", slug: "math-tools", plans: [briefs[0]] },
      controller.signal,
    )
    const outcome = pending.catch((error: unknown) => error)
    try {
      await within(started.promise, "the format correction's start", STEP_WAIT_MS)
      controller.abort(new Error("user stopped format correction"))
      expect(await outcome).toBeInstanceOf(Error)
      expect((await listPlanningRecords(root))[0].readyOid).toBeUndefined()
      const reviewer = [...api.sessions.values()].find((session) =>
        session.title.startsWith("Architect review:"),
      )
      if (!reviewer) {
        throw new Error("format-correction reviewer was not admitted")
      }
      expect(api.interrupted).toContain(reviewer.id)
    } finally {
      hold.resolve()
      await pending.catch(() => undefined)
    }
  },
  TEST_TIMEOUT_MS,
)

test("shared slots bound active work, release idempotently, and cancel queued workers", async () => {
  const pool = new PlanningPool(1)
  const release = await pool.acquire(signal())
  const controller = new AbortController()
  const pending = pool.acquire(controller.signal)
  controller.abort(new Error("cancel queued worker"))
  await expect(pending).rejects.toThrow("cancel queued worker")
  release()
  release()
  const next = await pool.acquire(signal())
  const aborted = new AbortController()
  aborted.abort()
  await expect(pool.acquire(aborted.signal)).rejects.toThrow()
  next()
})

test("discovery rejection, cached duplicate and model unavailability create no branches", async () => {
  const root = await fixture()
  const { planner, api } = plannerFor(root)
  await expect(planner.execute("main", { action: "author" }, signal())).rejects.toThrow("discovery")
  await expect(planner.execute("main", { action: "packet" }, signal())).rejects.toThrow(
    "not authorized",
  )
  await expect(
    planner.execute("main", { action: "discover", objective: "" }, signal()),
  ).rejects.toThrow("objective")
  const unavailable = new Planning(
    neutralView(new PlanningApi(root)),
    () => Promise.resolve(false),
    noop,
    { toolCalling: "code-mode" },
  )
  planners.push(unavailable)
  await expect(
    unavailable.execute("main", { action: "discover", objective: "math" }, signal()),
  ).rejects.toThrow(UNAVAILABLE_PLANNING_MODEL)
  expect(await listPlanningRecords(root)).toEqual([])
  const first = await planner.execute("main", { action: "discover", objective: "math" }, signal())
  await expect(
    planner.execute("main", { action: "discover", objective: "math" }, signal()),
  ).resolves.toEqual(first)
  await expect(
    planner.execute(
      "main",
      { action: "discover", objective: "math with the clarified user choices" },
      signal(),
    ),
  ).resolves.toEqual(first)
  expect(
    api.prompts.filter((text) => text.includes("discovery architect for Makina")),
  ).toHaveLength(1)
  const failures = api.milestones.filter(
    (message) => message.metadata?.action === "planning-discover-failed",
  )
  expect(failures.at(-1)?.text).toContain("objective is required")
})

test("discovery accepts the string session location and refuses a missing one", async () => {
  const root = await fixture()
  const stringApi = new LocationShapeApi(root, "string-location", root)
  const accepted = new Planning(neutralView(stringApi), () => Promise.resolve(true), noop, {
    toolCalling: "code-mode",
  })
  planners.push(accepted)
  await expect(
    accepted.execute("string-location", { action: "discover", objective: "math" }, signal()),
  ).resolves.toBeDefined()
  expect(stringApi.discoveryDirectory).toBeDefined()
  const missing = new Planning(
    neutralView(new LocationShapeApi(root, "missing-location", { directory: 1 })),
    () => Promise.resolve(true),
    noop,
    { toolCalling: "code-mode" },
  )
  planners.push(missing)
  await expect(
    missing.execute("missing-location", { action: "discover", objective: "math" }, signal()),
  ).rejects.toThrow("cannot determine the session's repository directory")
  expect(await listPlanningRecords(root)).toEqual([])
})

test("discovery falls back to an older host's legacy session directory field", async () => {
  const root = await fixture()
  const legacyApi = new LocationShapeApi(root, "legacy-directory", undefined, { directory: root })
  const planner = new Planning(neutralView(legacyApi), () => Promise.resolve(true), noop, {
    toolCalling: "code-mode",
  })
  planners.push(planner)
  await expect(
    planner.execute("legacy-directory", { action: "discover", objective: "math" }, signal()),
  ).resolves.toBeDefined()
  expect(legacyApi.discoveryDirectory).toBeDefined()
})

test("discovery outcome is host-published for a dropped Code Mode return", async () => {
  const root = await fixture()
  const { planner, api } = plannerFor(root)
  await planner.execute("main", { action: "discover", objective: "math" }, signal())
  const milestone = api.milestones.find(
    (message) => message.metadata?.action === "planning-discovery",
  )
  expect(milestone?.text).toContain("Host-published discovery outcome")
  expect(milestone?.text).toContain("Two plans: math-core")
})
