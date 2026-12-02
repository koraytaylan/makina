import { afterEach, beforeEach, expect, test } from "bun:test"
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { omissionMarker } from "@makina/core/excerpt.ts"
import { fixtureScratchRoot } from "@makina/core/execution.ts"
import { gitOk } from "@makina/core/git.ts"
import { noop } from "@makina/core/noop.ts"
import { Planning } from "@makina/core/planning.ts"
import { planningSnapshot } from "@makina/core/planningFiles.ts"
import { listPlanningRecords } from "@makina/core/planningRecords.ts"
import { replyExcerpt } from "@makina/core/planningRole.ts"
import type { PlanBrief } from "@makina/core/planningTypes.ts"
import type { KeyedSerializer } from "@makina/core/sequential.ts"
import { assignEnv, captureEnv } from "@makina/core/test/env.ts"
import { removeFixtures } from "@makina/core/test/execution.ts"
import { mathRepository } from "@makina/core/test/planFixture.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import { neutralView } from "./neutralSession.ts"
import { PlanningApi } from "./planningApi.ts"
import { signal } from "./planningApiState.ts"

const TEST_TIMEOUT_MS = 30_000
const WAIT_ATTEMPTS = 400
const WAIT_INTERVAL_MS = 50
const OVER_LIMIT_REPLY_WORDS = 1000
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

/** Poll until a background outcome is observable, failing the test instead of hanging. */
async function waitFor(condition: () => boolean, attempts = WAIT_ATTEMPTS): Promise<void> {
  if (!(await pollUntil(condition, { attempts, intervalMs: WAIT_INTERVAL_MS }))) {
    throw new Error("timed out waiting for a background outcome")
  }
}

test(
  "first plan and integration reviews are full audits; only real prior findings frame a corrective pass",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add("rejectPlanOnce").add("rejectIntegrationOnce")
    await author(planner, [briefs[0]])
    const planReviews = api.prompts.filter((text) => text.includes("Review ONLY docs/plans/"))
    expect(planReviews[0]).toContain("Initial independent review of this scope.")
    expect(planReviews[0]).not.toContain("corrective pass")
    expect(planReviews[0]).toContain("Host execution evidence")
    expect(planReviews[1]).toContain("This is a corrective pass")
    expect(planReviews[1]).toContain("Clarify the public addition interface.")
    const integrationReviews = api.prompts.filter((text) => text.includes("HIGH-LEVEL integration"))
    expect(integrationReviews).toHaveLength(2)
    expect(integrationReviews[0]).toContain("Initial independent review of this scope.")
    expect(integrationReviews[1]).toContain("This is a corrective pass")
    expect(integrationReviews[1]).toContain("Clarify the public addition interface.")
  },
  TEST_TIMEOUT_MS,
)

test(
  "a plan's first review after a failed host check is still a full audit",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add("breakInitialAuthoring")
    await author(planner, [briefs[0]])
    const authoring = api.prompts.filter((text) => text.includes("You are the architect OWNER"))
    expect(authoring).toHaveLength(2)
    expect(authoring[1]).toContain("Static readiness failed")
    const planReviews = api.prompts.filter((text) => text.includes("Review ONLY docs/plans/"))
    expect(planReviews).toHaveLength(1)
    expect(planReviews[0]).toContain("Initial independent review of this scope.")
    expect(planReviews[0]).not.toContain("corrective pass")
    expect(planReviews[0]).not.toContain("Static readiness failed")
  },
  TEST_TIMEOUT_MS,
)

test(
  "plan review findings stay in the next plan review after an intervening host check failure",
  async () => {
    const root = await fixture()
    const path = join(root, ".makina/factory.toml")
    const config = await readFile(path, "utf8")
    await writeFile(
      path,
      config.replace("plan_critic_iterations = 2", "plan_critic_iterations = 3"),
    )
    await gitOk(root, ["add", ".makina/factory.toml"])
    await gitOk(root, ["commit", "-qm", "test: three plan review rounds"])
    const { planner, api } = plannerFor(root)
    api.controls.add("rejectPlanOnce").add("breakFirstCorrection")
    await author(planner, [briefs[0]])
    const planReviews = api.prompts.filter((text) => text.includes("Review ONLY docs/plans/"))
    expect(planReviews).toHaveLength(2)
    expect(planReviews[0]).toContain("Initial independent review of this scope.")
    expect(planReviews[1]).toContain("This is a corrective pass")
    expect(planReviews[1]).toContain("Static readiness failed")
    expect(planReviews[1]).toContain('Latest independent review findings: [{"severity":"medium"')
    expect(planReviews[1]).toContain("Clarify the public addition interface.")
  },
  TEST_TIMEOUT_MS,
)

test(
  "integration findings stay in every later correction pass and its plan review",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add("rejectIntegrationOnce").add("breakFirstCorrection")
    await author(planner, [briefs[0]])
    const corrections = api.prompts.filter(
      (text) => text.includes("You are the architect OWNER") && !text.includes("Initial authoring"),
    )
    expect(corrections).toHaveLength(2)
    expect(corrections[0]).toContain("Clarify the public addition interface.")
    expect(corrections[0]).not.toContain("Corrective findings this plan must still resolve")
    expect(corrections[1]).toContain("Static readiness failed")
    expect(corrections[1]).toContain(
      'Corrective findings this plan must still resolve: [{"severity":"medium"',
    )
    expect(corrections[1]).toContain("Clarify the public addition interface.")
    const planReviews = api.prompts.filter((text) => text.includes("Review ONLY docs/plans/"))
    const corrected = planReviews.at(-1) ?? ""
    expect(corrected).toContain("This is a corrective pass")
    expect(corrected).toContain("Static readiness failed")
    expect(corrected).toContain("Clarify the public addition interface.")
    // The shell-less reviewer audits the host's witness output instead of running it.
    expect(corrected).toContain(
      "audit its baseline preflight witness against the host execution evidence above",
    )
    expect(corrected).not.toContain("execute its baseline preflight witness")
  },
  TEST_TIMEOUT_MS,
)

test(
  "duplicate concurrent packets and an early checkpoint are corrected without aborting the batch",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    let early = true
    api.earlyRequests = async (sessionId) => {
      if (!early) {
        return
      }
      early = false
      await expect(planner.execute(sessionId, { action: "checkpoint" }, signal())).rejects.toThrow(
        "checkpoint requires an existing plan document",
      )
    }
    api.controls.add("duplicatePacket")
    const result = (await author(planner, [briefs[0]])) as { reviewedCommit: string }
    expect(early).toBe(false)
    const [admitted, duplicate] = api.duplicatePacketResults
    expect(admitted?.status).toBe("fulfilled")
    expect(duplicate?.status).toBe("rejected")
    expect(String((duplicate as PromiseRejectedResult).reason)).toContain(
      "packet is already being authored: 0101-addition.md",
    )
    expect((await listPlanningRecords(root))[0].readyOid).toBe(result.reviewedCommit)
    // Every settled commit queue removes itself once no later commit is queued behind it.
    const { commits } = (planner as unknown as { state: { commits: KeyedSerializer } }).state
    await waitFor(() => commits.size === 0)
    expect(commits.size).toBe(0)
  },
  TEST_TIMEOUT_MS,
)

test("an over-limit architect reply is quoted by head and tail with an omission marker", () => {
  expect(replyExcerpt("BLOCKED: short")).toBe("BLOCKED: short")
  const reply = `${"start ".repeat(OVER_LIMIT_REPLY_WORDS)}BLOCKED: packet delegation unavailable`
  const excerpt = replyExcerpt(reply)
  expect(excerpt.length).toBeLessThan(reply.length)
  expect(excerpt).toStartWith("start start")
  expect(excerpt).toEndWith("BLOCKED: packet delegation unavailable")
  // The marker counts the code units the excerpt dropped: the reply's length less the excerpt's, plus the marker itself.
  let omitted = 0
  let previous = -1
  while (omitted !== previous) {
    previous = omitted
    omitted = reply.length - excerpt.length + omissionMarker(omitted).length
  }
  expect(excerpt).toContain(omissionMarker(omitted))
})

test("review snapshots frame entries so shifting a deleted file into its neighbour is detected", async () => {
  const root = await fixture()
  const scope = "docs/plans"
  await mkdir(join(root, scope), { recursive: true })
  await writeFile(join(root, scope, "a.md"), "alpha")
  await writeFile(join(root, scope, "b.md"), "beta")
  const before = await planningSnapshot(root, scope)
  const bMode = String((await lstat(join(root, scope, "b.md"))).mode)
  await writeFile(join(root, scope, "a.md"), `alpha${scope}/b.md${bMode}beta`)
  await rm(join(root, scope, "b.md"))
  expect(await planningSnapshot(root, scope)).not.toBe(before)
})

test("review snapshots record special files without reading them and deleted tracked files as missing", async () => {
  const root = await fixture()
  const scope = "docs/plans"
  await mkdir(join(root, scope), { recursive: true })
  await writeFile(join(root, scope, "a.md"), "alpha")
  await gitOk(root, ["add", "--", scope])
  await gitOk(root, ["commit", "-qm", "test: tracked review scope"])
  const tracked = await planningSnapshot(root, scope)
  await rm(join(root, scope, "a.md"))
  const deleted = await planningSnapshot(root, scope)
  expect(deleted).not.toBe(tracked)
  // A FIFO at a tracked path would block a plain read forever; it is framed by kind and mode.
  const fifo = Bun.spawnSync(["mkfifo", join(root, scope, "a.md")])
  expect(fifo.exitCode).toBe(0)
  const special = await planningSnapshot(root, scope)
  expect(special).not.toBe(deleted)
  expect(await planningSnapshot(root, scope)).toBe(special)
})
