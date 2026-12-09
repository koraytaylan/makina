import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, realpath } from "node:fs/promises"
import { join } from "node:path"
import { fixtureScratchRoot } from "@makina/core/execution.ts"
import { statusClean } from "@makina/core/gitStatus.ts"
import { noop } from "@makina/core/noop.ts"
import { Planning } from "@makina/core/planning.ts"
import { listPlanningRecords } from "@makina/core/planningRecords.ts"
import type { PlanBrief } from "@makina/core/planningTypes.ts"
import { confinesToCheckout } from "@makina/core/roleCheckoutOnly.ts"
import { assignEnv, captureEnv } from "@makina/core/test/env.ts"
import { removeFixtures } from "@makina/core/test/execution.ts"
import { mathRepository } from "@makina/core/test/planFixture.ts"
import { pollUntil, STEP_WAIT_MS, within } from "@makina/core/test/timing.ts"
import type { PermissionRule } from "@makina/core/types.ts"
import { neutralView } from "./neutralSession.ts"
import { BLOCKED_PACKET_REPLY, PlanningApi } from "./planningApi.ts"
import { signal } from "./planningApiState.ts"

const TEST_TIMEOUT_MS = 30_000
const WAIT_ATTEMPTS = 400
const WAIT_INTERVAL_MS = 50
/** Bounds how long a queued role stands in for model work before failing the test. */
const QUEUED_ROLE_WAIT_ATTEMPTS = 100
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
  "parallel plan owners and nested authors share the budget and serialized index",
  async () => {
    const root = await fixture(2)
    const { planner, api } = plannerFor(root)
    await author(planner)
    const [record] = await listPlanningRecords(root)
    expect(record.readyOid).toBeDefined()
    expect(await statusClean(record.directory)).toBe(true)
    const packets = [...api.sessions.values()].filter((session) =>
      session.title.startsWith("Reviewer packet author:"),
    )
    expect(packets).toHaveLength(2)
    for (const packet of packets) {
      expect(api.sessions.get(packet.parentID)?.title).toStartWith("Architect: 000")
      expect(packet.permissions).toContainEqual({ action: "*", resource: "*", effect: "deny" })
    }
    // Every planning role, owner, packet author and reviewer alike, reaches only its checkout.
    for (const session of api.sessions.values()) {
      expect(confinesToCheckout(session.permissions as PermissionRule[])).toBe(true)
    }
  },
  TEST_TIMEOUT_MS,
)

test.each(["invalidPacket", "omitPacket", "precomplete", "precompletePlan"])(
  "unsupported COMPLETE or structural failure %s cannot make a batch ready",
  async (mode) => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add(mode)
    await expect(author(planner, [briefs[0]])).rejects.toThrow()
    expect((await listPlanningRecords(root))[0].readyOid).toBeUndefined()
    expect(await statusClean(root)).toBe(true)
  },
  TEST_TIMEOUT_MS,
)

test(
  "a packet author's reported blocker fails the run closed, naming the packet and its reply",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add("blockedPacket")
    await expect(author(planner, [briefs[0]])).rejects.toThrow(
      `packet author produced no docs/plans/0001-math-core/tasks/0101-addition.md: ${BLOCKED_PACKET_REPLY}`,
    )
    expect(
      [...api.sessions.values()].filter((session) => session.title.startsWith("Architect review:")),
    ).toHaveLength(0)
    expect((await listPlanningRecords(root))[0].readyOid).toBeUndefined()
    expect(await statusClean(root)).toBe(true)
  },
  TEST_TIMEOUT_MS,
)

test(
  "a failed packet author aborts the batch before its architect queues behind another role's session",
  async () => {
    const root = await fixture(2)
    const { planner, api } = plannerFor(root)
    api.controls.add("blockedPacket")
    const started: string[] = []
    // Both plans' packet authors hold a slot at once: the first to start fails only once the
    // other is working, so the failure always finds a running role, which the batch abort must
    // interrupt rather than outlast.
    api.packetStarted = async (sessionId) => {
      started.push(sessionId)
      if (started.length === 1) {
        await waitFor(() => started.length === 2)
        return
      }
      await waitFor(() => api.interrupted.includes(sessionId), QUEUED_ROLE_WAIT_ATTEMPTS)
      throw new Error("running packet author interrupted")
    }
    await expect(author(planner)).rejects.toThrow(
      `/tasks/0101-addition.md: ${BLOCKED_PACKET_REPLY}`,
    )
    expect(started).toHaveLength(2)
    expect(api.interrupted).toContain(started[1])
  },
  TEST_TIMEOUT_MS,
)

test(
  "a batch abort that reaches a queued packet author before its session exists creates no session for it",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add("blockedPacket")
    const architectInterrupted = (): boolean =>
      api.interrupted.some((id) => api.sessions.get(id)?.title.startsWith("Architect: 000"))
    const hasPacketAuthor = (): boolean =>
      [...api.sessions.values()].some((session) =>
        session.title.startsWith("Reviewer packet author:"),
      )
    // Concurrency one: the plan whose packet author starts second was queued behind the first and
    // is granted the slot the failed first author frees. Its spawn reads its architect just before
    // the host would create its session; that read is held until the abort has reached the
    // architects, so the abort always arrives while that spawn is still under way.
    api.sessionLookedUp = async (sessionId) => {
      if (hasPacketAuthor() && api.sessions.get(sessionId)?.title.startsWith("Architect: 000")) {
        await waitFor(architectInterrupted, QUEUED_ROLE_WAIT_ATTEMPTS)
      }
    }
    await expect(author(planner)).rejects.toThrow(
      `/tasks/0101-addition.md: ${BLOCKED_PACKET_REPLY}`,
    )
    await waitFor(() => api.packetOutcomes.length === 2)
    expect(api.packetOutcomes.map((outcome) => outcome.status)).toEqual(["rejected", "rejected"])
    const packetAuthors = [...api.sessions.values()].filter((session) =>
      session.title.startsWith("Reviewer packet author:"),
    )
    expect(packetAuthors).toHaveLength(1)
    expect(api.prompts.filter((text) => text.includes("ONLY docs/plans/"))).toHaveLength(1)
  },
  TEST_TIMEOUT_MS,
)

test(
  "a checkpoint stages deletions from an execution directory left without files",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add("emptyExecution")
    await author(planner, [briefs[0]])
    expect(api.emptiedExecutionTracked).toBe("")
    expect(api.emptiedExecutionClean).toBe(true)
    expect((await listPlanningRecords(root))[0].readyOid).toBeDefined()
  },
  TEST_TIMEOUT_MS,
)

test(
  "a review infrastructure fault fails the run with its cause instead of becoming authoring feedback",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add("unreadableReviewScope")
    const rejection = author(planner, [briefs[0]])
    await expect(rejection).rejects.toThrow("EACCES")
    await expect(rejection).rejects.not.toThrow("Execution readiness failed")
    expect(
      [...api.sessions.values()].filter((session) => session.title.startsWith("Architect: 000")),
    ).toHaveLength(1)
    expect(
      [...api.sessions.values()].filter((session) => session.title.startsWith("Architect review:")),
    ).toHaveLength(0)
  },
  TEST_TIMEOUT_MS,
)

test(
  "cancellation cleans up admitted roles and allows a new explicit command",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    const started = Promise.withResolvers<void>()
    const hold = Promise.withResolvers<void>()
    api.discoveryStarted = () => started.resolve()
    api.holdDiscovery = () => hold.promise
    const controller = new AbortController()
    const pending = planner.execute(
      "main",
      { action: "discover", objective: "math" },
      controller.signal,
    )
    await within(started.promise, "the discovery's start", STEP_WAIT_MS)
    expect(() => planner.begin("main")).toThrow("already active")
    const other = plannerFor(root)
    await expect(
      other.planner.execute("other", { action: "discover", objective: "math" }, signal()),
    ).rejects.toThrow("another planning workflow")
    controller.abort(new Error("user stopped planning"))
    await expect(pending).rejects.toThrow()
    hold.resolve()
    expect(api.interrupted.length).toBeGreaterThan(0)
    expect(await listPlanningRecords(root)).toEqual([])
    api.holdDiscovery = undefined
    planner.begin("main")
    await planner.execute("main", { action: "discover", objective: "new math goal" }, signal())
    await planner.dispose()
    await expect(
      planner.execute("main", { action: "discover", objective: "math" }, signal()),
    ).rejects.toThrow("unloaded")
  },
  TEST_TIMEOUT_MS,
)

test.each(["noDelegation", "missingTasksDirectory", "selfAuthoredPacket", "failedDelegation"])(
  "delegation blocker %s stops the first author pass without spending the review budget",
  async (mode) => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add(mode)
    await expect(author(planner, [briefs[0]])).rejects.toThrow(
      (mode === "failedDelegation" && "packet author unavailable") ||
        "planning author produced no task packets for 0001-math-core: BLOCKED: packet delegation unavailable",
    )
    expect(
      [...api.sessions.values()].filter((session) => session.title.startsWith("Architect: 000")),
    ).toHaveLength(1)
    expect(
      [...api.sessions.values()].filter((session) => session.title.startsWith("Architect review:")),
    ).toHaveLength(0)
    const [record] = await listPlanningRecords(root)
    expect(record.readyOid).toBeUndefined()
    expect(await statusClean(root)).toBe(true)
  },
  TEST_TIMEOUT_MS,
)

/** Poll until a background outcome is observable, failing the test instead of hanging. */
async function waitFor(condition: () => boolean, attempts = WAIT_ATTEMPTS): Promise<void> {
  if (!(await pollUntil(condition, { attempts, intervalMs: WAIT_INTERVAL_MS }))) {
    throw new Error("timed out waiting for a background outcome")
  }
}
