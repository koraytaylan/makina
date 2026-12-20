import { afterEach, beforeEach, expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { mkdir, mkdtemp, readFile, realpath } from "node:fs/promises"
import { join } from "node:path"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { fixtureScratchRoot } from "@makina/core/execution.ts"
import { gitOk } from "@makina/core/git.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { statusClean } from "@makina/core/gitStatus.ts"
import { noop } from "@makina/core/noop.ts"
import { Planning } from "@makina/core/planning.ts"
import {
  approvePlanningBatches,
  approvePlanningBranch,
  selectApprovalBatches,
} from "@makina/core/planningApproval.ts"
import { planningRecordAtLocation } from "@makina/core/planningRecordRead.ts"
import { listPlanningRecords, savePlanningRecord } from "@makina/core/planningRecords.ts"
import type { PlanBrief } from "@makina/core/planningTypes.ts"
import { assignEnv, captureEnv } from "@makina/core/test/env.ts"
import { removeFixtures } from "@makina/core/test/execution.ts"
import { mathRepository } from "@makina/core/test/planFixture.ts"
import { neutralView } from "./neutralSession.ts"
import { PlanningApi } from "./planningApi.ts"
import { signal } from "./planningApiState.ts"

const TEST_TIMEOUT_MS = 30_000
/** A well-formed object id that no fixture repository contains. */
const MISSING_OBJECT_ID = "ffffffffffffffffffffffffffffffffffffffff"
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
  "approval reports an unreadable recorded landing with Git's diagnostics, not as an unreachable one",
  async () => {
    const root = await fixture()
    await author(plannerFor(root).planner, [briefs[0]])
    await approvePlanningBranch(root, "math-tools")
    const [record] = await listPlanningRecords(root)
    // An object the repository never had makes Git exit 128 rather than report "not an ancestor".
    await savePlanningRecord({ ...record, approvedOid: MISSING_OBJECT_ID })
    const before = await revParse(root, "refs/heads/main")
    const failure = approvePlanningBranch(root, "math-tools")
    await expect(failure).rejects.toThrow("merge-base --is-ancestor")
    await expect(failure).rejects.not.toThrow("no longer reachable")
    expect(await revParse(root, "refs/heads/main")).toBe(before)
  },
  TEST_TIMEOUT_MS,
)

test(
  "approval refuses a squash that stages nothing because the base already holds the plans",
  async () => {
    const root = await fixture()
    await author(plannerFor(root).planner, [briefs[0]])
    const [record] = await listPlanningRecords(root)
    // The exact reviewed plan tree, committed under a subject that is not an approval landing.
    await gitOk(root, ["checkout", String(record.readyOid), "--", "docs/plans"])
    await gitOk(root, ["commit", "-qm", "docs: copy the reviewed plans by hand"])
    const before = await revParse(root, "refs/heads/main")
    await expect(approvePlanningBranch(root, "math-tools")).rejects.toThrow(
      "approval squash stages no plan changes on main; nothing landed",
    )
    expect(await revParse(root, "refs/heads/main")).toBe(before)
    expect(await statusClean(root)).toBe(true)
    expect((await listPlanningRecords(root))[0].approvedOid).toBeUndefined()
  },
  TEST_TIMEOUT_MS,
)

test(
  "an approval lands past a change the user makes to an unrelated file once it starts landing, and keeps that change",
  async () => {
    const root = await fixture()
    await author(plannerFor(root).planner, [briefs[0]])
    const before = await revParse(root, "refs/heads/main")
    const report = await approvePlanningBranch(root, "math-tools", {
      log: (message) => {
        // The user edits the invoking checkout once the approval starts landing.
        if (message.startsWith("approval of ")) {
          writeFileSync(join(root, "concurrent.txt"), "user edit during approval")
        }
      },
    })
    expect(report).toContain("Approved plans/math-tools")
    expect(await revParse(root, "refs/heads/main")).not.toBe(before)
    expect(await readFile(join(root, "concurrent.txt"), "utf8")).toBe("user edit during approval")
    expect(await gitOk(root, ["status", "--porcelain=v1", "--untracked-files=all"])).toBe(
      "?? concurrent.txt\n",
    )
    expect((await listPlanningRecords(root))[0].approvedOid).toBeDefined()
    expect(await gitOk(root, ["worktree", "list", "--porcelain"])).not.toContain("approval")
  },
  TEST_TIMEOUT_MS,
)

test("a planning record belongs only at the location, checkout and branch its file name implies", () => {
  const base = join("/state", "planning", "key")
  const located = { root: "/repo", directory: join(base, "auth"), branch: "plans/auth" }
  expect(planningRecordAtLocation("/repo", base, "auth.json", located)).toBe(true)
  expect(planningRecordAtLocation("/other", base, "auth.json", located)).toBe(false)
  expect(planningRecordAtLocation("/repo", base, "billing.json", located)).toBe(false)
  expect(
    planningRecordAtLocation("/repo", base, "auth.json", { ...located, branch: "plans/billing" }),
  ).toBe(false)
  expect(
    planningRecordAtLocation("/repo", base, "auth.json", { ...located, directory: "/elsewhere" }),
  ).toBe(false)
  expect(planningRecordAtLocation("/repo", base, "auth.json", {})).toBe(false)
})

test(
  "a correction pass retires an obsolete committed packet through the host, refusing unsafe retires",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add("retirePacket")
    const result = (await author(planner, [briefs[0]])) as { branch: string }
    const outcomes = api.retireOutcomes
    if (!outcomes) {
      throw new Error("the correction pass never retired the obsolete packet")
    }
    expect(outcomes.retired).toEqual({ file: "0102-obsolete.md", retired: true, committed: true })
    // Retiring a packet that is being authored is refused; the authoring itself proceeds.
    expect(outcomes.concurrent[0]?.status).toBe("fulfilled")
    const [, busy] = outcomes.concurrent
    expect(busy?.status === "rejected" && errorMessage(busy.reason)).toBe(
      "packet is already being authored: 0101-addition.md",
    )
    expect(
      outcomes.rejected.map(
        (outcome) => outcome.status === "rejected" && errorMessage(outcome.reason),
      ),
    ).toEqual([
      "retire requires an existing WWSS-slug.md packet file",
      "retire requires an existing WWSS-slug.md packet file",
      "retire requires an existing committed task packet of this plan: docs/plans/0001-math-core/tasks/0199-missing.md",
      "retire requires an existing WWSS-slug.md packet file",
    ])
    const tasks = "docs/plans/0001-math-core/tasks"
    expect(await gitOk(root, ["ls-tree", "--name-only", `${result.branch}:${tasks}`])).toBe(
      "0101-addition.md\n",
    )
    expect(
      await gitOk(root, ["log", "--format=%s", "--diff-filter=D", result.branch, "--", tasks]),
    ).toBe("docs(plans): retire 0001-math-core/0102-obsolete.md\n")
    const [record] = await listPlanningRecords(root)
    expect(record.readyOid).toBe(await revParse(root, `refs/heads/${result.branch}`))
  },
  TEST_TIMEOUT_MS,
)

test(
  "a kill-switch stop after a landing reports the landed batch and the batches it stopped",
  async () => {
    const root = await fixture()
    await author(plannerFor(root).planner, [briefs[0]])
    await author(plannerFor(root).planner, [
      { slug: "math-ui", objective: "Display the addition result", dependsOn: ["0001-math-core"] },
    ])
    const batches = selectApprovalBatches(await listPlanningRecords(root), "")
    const stop = new AbortController()
    const report = await approvePlanningBatches(root, batches, {
      signal: stop.signal,
      progress: (message) => {
        if (message.startsWith("Approving plans/math-tools-2")) {
          stop.abort(new Error("plan approval stopped by the kill switch"))
        }
      },
    })
    expect(report).toContain("Approved plans/math-tools: squash-merged 1 plan(s)")
    expect(report).toContain(
      "Stopped at plans/math-tools-2: plan approval stopped by the kill switch; it and 0 later batch(es) remain unapproved.",
    )
    const records = await listPlanningRecords(root)
    expect(records.filter((record) => record.approvedOid).map((record) => record.branch)).toEqual([
      "plans/math-tools",
    ])
  },
  TEST_TIMEOUT_MS * 2,
)
