import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { APPROVE_COMMAND_NAME, SUMMARY_COMMAND_NAME } from "../src/commandText.ts"
import { fixtureScratchRoot } from "../src/execution.ts"
import { PROVIDER_ID_KEY } from "../src/externalKeys.ts"
import { gitOk } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { statusClean } from "../src/gitStatus.ts"
import { noop } from "../src/noop.ts"
import { Planning } from "../src/planning.ts"
import { approvePlanningBranch } from "../src/planningApproval.ts"
import { listPlanningRecords } from "../src/planningRecords.ts"
import type { PlanBrief } from "../src/planningTypes.ts"
import { assignEnv, captureEnv } from "./env.ts"
import { removeFixtures } from "./execution.ts"
import { neutralView } from "./neutralSession.ts"
import { mathRepository } from "./planFixture.ts"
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

test(
  "planning refuses a failed feasibility witness before independent review or readiness",
  async () => {
    const root = await fixture()
    const before = await revParse(root, "HEAD")
    const { planner, api } = plannerFor(root)
    api.controls.add("failedPreflight")
    await expect(author(planner, [briefs[0]])).rejects.toThrow("Plan feasibility failed")
    expect(await revParse(root, "HEAD")).toBe(before)
    expect(await statusClean(root)).toBe(true)
    expect((await listPlanningRecords(root))[0].approvedOid).toBeUndefined()
    expect((await listPlanningRecords(root))[0].readyOid).toBeUndefined()
    expect(
      [...api.sessions.values()].filter((session) => session.title.startsWith("Architect review:")),
    ).toHaveLength(0)
  },
  TEST_TIMEOUT_MS,
)

test(
  "approval rechecks feasibility against a changed merged baseline without publishing",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add("baseSensitivePreflight")
    const result = (await author(planner, [briefs[0]])) as { branch: string }
    await writeFile(join(root, "baseline-blocker"), "new baseline condition\n")
    await gitOk(root, ["add", "baseline-blocker"])
    await gitOk(root, ["commit", "-qm", "test: changed baseline"])
    const before = await revParse(root, "HEAD")
    await expect(approvePlanningBranch(root, result.branch)).rejects.toThrow(
      "Plan feasibility failed",
    )
    expect(await revParse(root, "HEAD")).toBe(before)
    expect(await statusClean(root)).toBe(true)
    expect((await listPlanningRecords(root))[0].approvedOid).toBeUndefined()
  },
  TEST_TIMEOUT_MS,
)

test("planning tracks every session it spawns, and none stays tracked once its finish is confirmed", async () => {
  const root = await fixture()
  const api = new PlanningApi(root)
  const spawned = new Set<string>()
  const tracked = new Set<string>()
  const planner = new Planning(neutralView(api), () => Promise.resolve(true), noop, {
    toolCalling: "code-mode",
    tracking: {
      trackSession: (id) => {
        spawned.add(id)
        tracked.add(id)
      },
      untrackSession: (id) => {
        tracked.delete(id)
      },
    },
  })
  api.planner = planner
  planners.push(planner)
  await author(planner, [briefs[0]])
  expect(spawned.size).toBeGreaterThan(0)
  expect(tracked.size).toBe(0)
})

test(`the ready result names /${APPROVE_COMMAND_NAME} on the code-mode host only, and the direct host names no approval command`, async () => {
  const codeRoot = await fixture()
  const { planner, api } = plannerFor(codeRoot)
  const codeResult = (await author(planner)) as { next: string }
  expect(codeResult.next).toBe(
    `/${SUMMARY_COMMAND_NAME}; /${APPROVE_COMMAND_NAME} plans/math-tools`,
  )
  expect(
    api.milestones.find((message) => message.metadata?.action === "planning-author")?.text,
  ).toContain(`Approve with /${APPROVE_COMMAND_NAME} plans/math-tools. Plans:`)
  const directRoot = await fixture()
  const directApi = new PlanningApi(directRoot)
  const direct = new Planning(neutralView(directApi), () => Promise.resolve(true), noop, {
    toolCalling: "direct",
  })
  directApi.planner = direct
  planners.push(direct)
  const directResult = (await author(direct)) as { next: string }
  expect(directResult.next).toBe(
    "This host has no approval command, so approve plans/math-tools on a host that offers one",
  )
  const milestone = directApi.milestones.find(
    (message) => message.metadata?.action === "planning-author",
  )?.text
  expect(milestone).toContain(
    "This host has no approval command, so approve it on a host that offers one. Plans:",
  )
  expect(`${directResult.next} ${milestone}`).not.toContain(`/${SUMMARY_COMMAND_NAME}`)
})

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
  "main-chat pipeline delegates packets with concurrency one, commits incrementally, reviews and squash-lands the batch",
  async () => {
    const root = await fixture()
    const before = await revParse(root, "HEAD")
    const { planner, api } = plannerFor(root)
    const result = (await author(planner)) as { branch: string; reviewedCommit: string }
    expect(result.branch).toBe("plans/math-tools")
    const authored = api.milestones.find(
      (message) => message.metadata?.action === "planning-author",
    )
    expect(authored?.text).toContain("plans/math-tools")
    expect(authored?.text).toContain("0001-math-core")
    expect(await revParse(root, "HEAD")).toBe(before)
    expect(await statusClean(root)).toBe(true)
    const [record] = await listPlanningRecords(root)
    expect(record.plans.map((plan) => plan.slug)).toEqual(["0001-math-core", "0002-math-ui"])
    expect(record.readyOid).toBe(result.reviewedCommit)
    expect(
      (await gitOk(root, ["log", "--format=%s", `${before}..${record.branch}`])).trim().split("\n")
        .length,
    ).toBeGreaterThan(1)
    const sessions = [...api.sessions.values()]
    expect(
      sessions.filter((session) => session.title.startsWith("Reviewer packet author:")),
    ).toHaveLength(2)
    expect(sessions.every((session) => !session.title.toLowerCase().includes("orchestrator"))).toBe(
      true,
    )
    expect(sessions.find((session) => session.title.startsWith("Reviewer packet"))?.model).toEqual({
      [PROVIDER_ID_KEY]: "test",
      id: "reviewer",
      variant: "medium",
    })
    expect(api.interrupted).toHaveLength(sessions.length)
    expect(api.prompts.find((text) => text.includes("HIGH-LEVEL integration"))).toContain(
      "do not reread or re-review task packets",
    )
    const report = await approvePlanningBranch(root, record.branch)
    expect(report).toContain("squash-merged 2 plan(s) into main")
    expect(await gitOk(root, ["rev-list", "--count", `${before}..HEAD`])).toBe("1\n")
    expect(await revParse(root, `refs/heads/${record.branch}`)).toBe(result.reviewedCommit)
    expect(
      await readFile(join(root, "docs", "plans", "0001-math-core", "PLAN.md"), "utf8"),
    ).toContain("objective:")
    expect(await approvePlanningBranch(root, record.branch)).toContain("Already approved")
  },
  TEST_TIMEOUT_MS,
)

test(
  "plan and high-level integration findings return to owners, with fresh independent reviews",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add("rejectPlanOnce").add("rejectIntegrationOnce")
    await author(planner, [briefs[0]])
    expect(api.prompts.filter((text) => text.includes("Feedback for this pass: [{"))).toHaveLength(
      2,
    )
    expect(
      [...api.sessions.values()].filter((session) =>
        session.title.startsWith("Architect review: plan integration"),
      ),
    ).toHaveLength(2)
  },
  TEST_TIMEOUT_MS,
)
