import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, realpath } from "node:fs/promises"
import { join } from "node:path"
import { fixtureScratchRoot } from "@makina/core/execution.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { statusClean } from "@makina/core/gitStatus.ts"
import { noop } from "@makina/core/noop.ts"
import { Planning } from "@makina/core/planning.ts"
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
  "pre-dispatch action and packet errors can be corrected in the same architect session",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.invalidRequests = async (sessionId) => {
      await Promise.all(
        ["discover", "author", "unknown"].map((action) =>
          expect(
            planner.execute(sessionId, { action, objective: "placeholder" }, signal()),
          ).rejects.toThrow(
            "bound plan architects may only request packet, retire or checkpoint actions",
          ),
        ),
      )
      await Promise.all(
        [
          { file: "invalid", instructions: "Invalid packet" },
          { file: "tasks/0101-addition.md", instructions: "Invalid path" },
          { file: "../0101-addition.md", instructions: "Traversal" },
          { file: "0101-addition.md", instructions: " " },
          { file: "0101-addition.md" },
          { instructions: "Missing file" },
          { file: 1, instructions: "Invalid file type" },
          { file: "0101-addition.md", instructions: 1 },
        ].map((input) =>
          expect(
            planner.execute(sessionId, { action: "packet", ...input }, signal()),
          ).rejects.toThrow("packet requires a WWSS-slug.md file and complete task instructions"),
        ),
      )
    }
    await author(planner, [briefs[0]])
    const sessions = [...api.sessions.values()]
    expect(sessions.filter((session) => session.title.startsWith("Architect: 000"))).toHaveLength(1)
    expect(sessions.filter((session) => session.title.startsWith("Reviewer packet"))).toHaveLength(
      1,
    )
    expect(sessions.filter((session) => session.title.includes("planning discovery"))).toHaveLength(
      1,
    )
    const [record] = await listPlanningRecords(root)
    expect(record.readyOid).toBe(await revParse(record.directory, "HEAD"))
    expect(await statusClean(record.directory)).toBe(true)
    expect(await statusClean(root)).toBe(true)
  },
  TEST_TIMEOUT_MS,
)

test.each(["removedDelegatedPackets", "emptyDelegatedPackets"])(
  "lost delegated output %s stops the first pass without consuming review retries",
  async (mode) => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add(mode)
    await expect(author(planner, [briefs[0]])).rejects.toThrow(
      "planning author produced no task packets for 0001-math-core: COMPLETE",
    )
    expect(
      [...api.sessions.values()].filter((session) => session.title.startsWith("Architect: 000")),
    ).toHaveLength(1)
    expect((await listPlanningRecords(root))[0].readyOid).toBeUndefined()
  },
  TEST_TIMEOUT_MS,
)

test(
  "document correction retains prior delegated packets without reauthoring unaffected work",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add("rejectPlanOnce")
    api.controls.add("reusePacket")
    await author(planner, [briefs[0]])
    expect((await listPlanningRecords(root))[0].readyOid).toBeDefined()
    expect(
      [...api.sessions.values()].filter((session) => session.title.startsWith("Reviewer packet")),
    ).toHaveLength(1)
    expect(
      [...api.sessions.values()].filter((session) => session.title.startsWith("Architect: 000")),
    ).toHaveLength(2)
  },
  TEST_TIMEOUT_MS,
)

test(
  "an extra packet without a successful delegated author fails before structural review retries",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add("undelegatedPacket")
    await expect(author(planner, [briefs[0]])).rejects.toThrow(
      "task packet has no delegated author: docs/plans/0001-math-core/tasks/0102-extra.md",
    )
    expect(
      [...api.sessions.values()].filter((session) => session.title.startsWith("Architect: 000")),
    ).toHaveLength(1)
    expect((await listPlanningRecords(root))[0].readyOid).toBeUndefined()
  },
  TEST_TIMEOUT_MS,
)

test(
  "disposing a routing instance preserves its owner's active run and stale roles lose authority",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    const peer = new Planning(neutralView(api), () => Promise.resolve(true), noop, {
      toolCalling: "code-mode",
    })
    planners.push(peer)
    const started = Promise.withResolvers<void>()
    const hold = Promise.withResolvers<void>()
    api.discoveryStarted = () => started.resolve()
    api.holdDiscovery = () => hold.promise
    const pending = planner.execute("main", { action: "discover", objective: "math" }, signal())
    await within(started.promise, "the discovery's start", STEP_WAIT_MS)
    try {
      expect(() => peer.begin("main")).toThrow("already active")
      await peer.dispose()
      hold.resolve()
      await pending
      const [role] = [...api.sessions.values()]
      const router = new Planning(neutralView(api), () => Promise.resolve(true), noop, {
        toolCalling: "code-mode",
      })
      planners.push(router)
      await expect(router.execute(role.id, { action: "checkpoint" }, signal())).rejects.toThrow(
        "not authorized",
      )
      await planner.dispose()
      await expect(router.execute("main", { action: "author" }, signal())).rejects.toThrow(
        "run discovery",
      )
    } finally {
      hold.resolve()
      await pending.catch(() => undefined)
    }
  },
  TEST_TIMEOUT_MS,
)

test(
  "a separately loaded module shares ownership and owner disposal cancels routed work",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    const reloaded = (await import(
      new URL(`../../core/src/planning.ts?instance=${crypto.randomUUID()}`, import.meta.url).href
    )) as typeof import("@makina/core/planning.ts")
    const peer = new reloaded.Planning(neutralView(api), () => Promise.resolve(true), noop, {
      toolCalling: "code-mode",
    })
    planners.push(peer)
    api.planner = peer
    await planner.execute("main", { action: "discover", objective: "math" }, signal())
    await peer.execute(
      "main",
      { action: "author", slug: "math-tools", plans: [briefs[0]] },
      signal(),
    )
    expect((await listPlanningRecords(root))[0].readyOid).toBeDefined()
    const started = Promise.withResolvers<void>()
    const hold = Promise.withResolvers<void>()
    api.discoveryStarted = () => started.resolve()
    api.holdDiscovery = () => hold.promise
    const pending = planner.execute("main", { action: "discover", objective: "math" }, signal())
    const outcome = pending.catch((error: unknown) => error)
    await within(started.promise, "the discovery's start", STEP_WAIT_MS)
    try {
      await expect(
        peer.execute("unrelated", { action: "discover", objective: "math" }, signal()),
      ).rejects.toThrow("another planning workflow")
      await planner.dispose()
      expect(await outcome).toMatchObject({ message: "planning plugin unloaded" })
      await expect(peer.execute("main", { action: "author" }, signal())).rejects.toThrow(
        "run discovery",
      )
      const role = [...api.sessions.values()].at(-1)
      if (!role) {
        throw new Error("discovery role was not admitted")
      }
      await expect(peer.execute(role.id, { action: "checkpoint" }, signal())).rejects.toThrow(
        "not authorized",
      )
      api.holdDiscovery = undefined
      await peer.execute("main", { action: "discover", objective: "new math goal" }, signal())
    } finally {
      hold.resolve()
      await pending.catch(() => undefined)
    }
  },
  TEST_TIMEOUT_MS,
)
