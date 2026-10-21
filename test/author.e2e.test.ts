/**
 * Main-chat command admission and backward-compatible legacy draft publication;
 * branch-based worker and approval lifecycles are exercised in planning.test.ts.
 * No model calls, no OpenCode server.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import process from "node:process"
import { approvePlan, replacePlanName, startPlanAuthor } from "../src/author.ts"
import { assertDraftsOutsideRepository, draftsDir, listDrafts } from "../src/drafts.ts"
import { gitOk, shortOid } from "../src/git.ts"
import { noop } from "../src/noop.ts"
import { validatePlan } from "../src/plan.ts"
import { existingPlans, parsePlanNumber } from "../src/planNumbers.ts"
import {
  createPlanningBranch,
  listPlanningRecords,
  planningDirectory,
  savePlanningRecord,
} from "../src/planningBranch.ts"
import type { SessionApi } from "../src/sessions.ts"
import { initTestRepository, removeFixtures, sh } from "./execution.ts"

const AUTHORING_TEST_TIMEOUT_MS = 60_000
const EXECUTABLE_HOOK_MODE = 0o755
/** Readable and listable but not writable: removing the directory's entries fails. */
const READ_ONLY_DIRECTORY_MODE = 0o555
/** Owner-writable directory mode restored after a read-only test fixture. */
const WRITABLE_DIRECTORY_MODE = 0o755

const roots: string[] = []
let stagingBases: string[] = []
const originalStateHome = process.env.XDG_STATE_HOME
let stateHome = ""

// Planning worktrees and records live under a private state home, never the user's.
// Resolved so worktree path checks hold behind a symlinked tmpdir.
beforeEach(async () => {
  stateHome = await realpath(await mkdtemp(join(tmpdir(), "author-state-")))
  process.env.XDG_STATE_HOME = stateHome
})

afterEach(async () => {
  await removeFixtures([...roots.splice(0), stateHome])
  await Promise.all(stagingBases.map((base) => rm(base, { recursive: true, force: true })))
  stagingBases = []
  delete process.env.MAKINA_DRAFTS_DIR
  if (originalStateHome === undefined) delete process.env.XDG_STATE_HOME
  else process.env.XDG_STATE_HOME = originalStateHome
})

/** The message of an approval refusal, which is thrown rather than reported as success. */
async function refusal(approval: Promise<string>): Promise<string> {
  try {
    await approval
  } catch (error) {
    return (error as Error).message
  }
  throw new Error("approval was expected to be refused")
}

/** Point draft staging at a disposable directory for one test. */
function stagingFor(): void {
  const base = join(tmpdir(), `makina-drafts-${crypto.randomUUID()}`)
  stagingBases.push(base)
  process.env.MAKINA_DRAFTS_DIR = base
}

const ARCHITECTURE = `# Architecture

## Invariants

| id | invariant | guards | enforced at |
|---|---|---|---|
| INV-1 | mathmod functions return correct integers | \`export function add(\` | checks/verify-mathmod.ts |

## State

None — nothing.

## Untrusted inputs

None — nothing.
`

const TASK_0101 = `---
id: add-math-functions
title: "Add math functions to mathmod"
workstream: "0001"
kind: task
depends_on: []
gated: false
touches:
  - src/mathmod.ts
status: todo
merged_as: ""
---
# Add math functions to mathmod

**Steps:**
1. Create \`src/mathmod.ts\` exporting \`add(a, b)\`.

- **Done when:** \`bun run checks/verify-mathmod.ts\` exits 0 proving \`add(2, 3) === 5\`. [INV-1]
`

class FakeApi implements SessionApi {
  private lastPrompt = ""
  private lastSessionID = "main-1"
  private lastDelivery: unknown
  private root = ""
  created: Record<string, unknown> | undefined
  private location = ""

  constructor(private readonly onPrompt?: (root: string, prompt: string) => Promise<void>) {}

  bindRoot(root: string) {
    this.root = root
    this.location = root
  }

  create(input?: Record<string, unknown>): Promise<{ id: string }> {
    if (input?.agent !== "build") {
      return Promise.reject(new Error(`Agent not found: ${String(input?.agent)}`))
    }
    this.created = input ?? {}
    return Promise.resolve({ id: "child-1" })
  }
  get(): Promise<Record<string, unknown>> {
    return Promise.resolve({
      id: this.lastSessionID,
      model: { providerID: "test", id: "model" },
      location: { directory: this.location },
    })
  }
  remove(): Promise<void> {
    return Promise.resolve()
  }
  update(): Promise<void> {
    return Promise.resolve()
  }
  move(input: { directory: string }): Promise<void> {
    this.location = input.directory
    return Promise.resolve()
  }
  environment(): Promise<void> {
    return Promise.resolve()
  }
  interrupt(): Promise<void> {
    return Promise.resolve()
  }
  async prompt(input: Record<string, unknown>): Promise<unknown> {
    this.lastPrompt = String(input.text ?? "")
    this.lastSessionID = String(input.sessionID ?? "")
    this.lastDelivery = input.delivery
    await this.onPrompt?.(this.root, this.lastPrompt)
    return {}
  }
  wait(): Promise<unknown> {
    return Promise.resolve(undefined)
  }
  context(): Promise<readonly unknown[]> {
    return Promise.resolve([] as const)
  }
  get saw() {
    return {
      created: this.created,
      prompt: this.lastPrompt,
      sessionID: this.lastSessionID,
      delivery: this.lastDelivery,
    }
  }
}

async function buildRepo(name: string): Promise<string> {
  const root = join(tmpdir(), `makina-author-${name}-${crypto.randomUUID()}`)
  roots.push(root)
  await mkdir(join(root, "docs", "plans"), { recursive: true })
  await writeFile(
    join(root, "README.md"),
    "# mathmod\n\n## Quality gates\n\n- `bun run checks/verify-mathmod.ts` must pass (exit 0).\n",
  )
  await mkdir(join(root, "checks"), { recursive: true })
  await writeFile(
    join(root, "checks", "verify-mathmod.ts"),
    `import { add } from "../src/mathmod.ts"\nif (add(2, 3) !== 5) process.exit(1)\n`,
  )
  // An existing plan to exercise numbering.
  const existing = join(root, "docs", "plans", "0003-existing-thing")
  await mkdir(join(existing, "tasks"), { recursive: true })
  await writeFile(join(existing, "PLAN.md"), "---\nobjective: existing thing\n---\n# scope\n")
  await writeFile(join(existing, "ARCHITECTURE.md"), ARCHITECTURE)
  await writeFile(join(existing, "STATUS.md"), "# status\n")
  await writeFile(
    join(existing, "tasks", "0101-thing.md"),
    `---\nid: thing\ntitle: "T"\nworkstream: "0001"\nkind: task\ndepends_on: []\ngated: false\ntouches:\n  - src/thing.ts\nstatus: done\nmerged_as: "abc"\n---\n# T\n\n**Steps:**\n1. s\n\n- **Done when:** \`bun run x\` exits 0. [INV-1]\n`,
  )
  await sh(
    root,
    "git init -q -b main && git config user.email t@e.invalid && git config user.name test && git add -A && git commit -qm 'chore: test repo'",
  )
  return root
}

/** Stage a contract-valid draft in the staging area, without any session. */
async function stageDraft(root: string, name: string): Promise<string> {
  const dir = join(draftsDir(root), name)
  await mkdir(join(dir, "tasks"), { recursive: true })
  await writeFile(
    join(dir, "PLAN.md"),
    "---\nobjective: Add math functions\n---\n# Add math functions\n",
  )
  await writeFile(join(dir, "ARCHITECTURE.md"), ARCHITECTURE)
  await writeFile(
    join(dir, "STATUS.md"),
    `# Plan ${name} — status\n\n| Run state | Tasks |\n|---|---|\n| Not started | 0/1 |\n`,
  )
  await writeFile(join(dir, "tasks", "0101-add-math-functions.md"), TASK_0101)
  return dir
}

describe("plan name rewriting", () => {
  test("only whole plan-name tokens are replaced", () => {
    const text =
      "Plan 0002-auth depends on 0002-auth-core and x0002-auth; see docs/plans/0002-auth/PLAN.md."
    expect(replacePlanName(text, "0002-auth", "0005-auth")).toBe(
      "Plan 0005-auth depends on 0002-auth-core and x0002-auth; see docs/plans/0005-auth/PLAN.md.",
    )
  })

  test("replacement text is literal and absent names leave text unchanged", () => {
    expect(replacePlanName("0002-a", "0002-a", "0005-$&")).toBe("0005-$&")
    expect(replacePlanName("nothing here", "0002-a", "0005-a")).toBe("nothing here")
    // Regular-expression metacharacters in the old name match only themselves.
    expect(replacePlanName("0002-a.b and 0002-aXb", "0002-a.b", "0005-c")).toBe(
      "0005-c and 0002-aXb",
    )
  })
})

test("draft staging inside a repository is refused without writing", async () => {
  const root = await buildRepo("unsafe-staging")
  process.env.MAKINA_DRAFTS_DIR = join(root, "drafts")
  // Empty untracked directories never appear in `git status --porcelain`.
  await mkdir(draftsDir(root), { recursive: true })
  await expect(assertDraftsOutsideRepository(root)).rejects.toThrow("outside every repository")
  expect((await sh(root, "git status --porcelain")).output.trim()).toBe("")
})

const AUTHORING_INSTRUCTIONS = [
  "planning orchestrator IN THIS MAIN CONVERSATION",
  "perform preflight YOURSELF",
  "without creating a branch",
  "add integer math functions with a unit suite",
  "highest-level approach",
  "agreed decomposition",
  "Ask the user ONLY",
  "ONE total concurrency budget",
  "squash-merges",
]

test(
  "the command records the planning protocol in the main chat without starting workers or branches",
  async () => {
    stagingFor()
    const root = await buildRepo("handoff")
    const api = new FakeApi()
    api.bindRoot(root)
    await startPlanAuthor({
      api,
      root,
      invokingSessionID: "main-1",
      objective: "add integer math functions with a unit suite",
    })
    expect(api.saw.sessionID).toBe("main-1")
    expect(api.saw.delivery).toBe("steer")
    expect(api.saw.created).toBeUndefined()
    for (const instruction of AUTHORING_INSTRUCTIONS) expect(api.saw.prompt).toContain(instruction)
    expect(api.saw.prompt).not.toContain("git commit")
    expect(await existingPlans(root)).toEqual(["0003-existing-thing"])
    const status = await sh(root, "git status --porcelain")
    expect(status.output.trim()).toBe("")
    const log = await sh(root, "git log --oneline")
    expect(log.output.trim().split("\n")).toHaveLength(1)
    expect(await listDrafts(root)).toEqual([])
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test("authoring uses the built-in agent without stranding activity in the idle parent inbox", async () => {
  stagingFor()
  const root = await buildRepo("startup")
  const events: string[] = []
  const api = new FakeApi(() => {
    events.push("admitted")
    return Promise.resolve()
  })
  api.bindRoot(root)
  const observed: SessionApi = {
    ...api,
    create: api.create.bind(api),
    get: api.get.bind(api),
    move: api.move.bind(api),
    environment: api.environment.bind(api),
    interrupt: api.interrupt.bind(api),
    remove: api.remove.bind(api),
    prompt: api.prompt.bind(api),
    wait: api.wait.bind(api),
    context: api.context.bind(api),
    synthetic: (input) => {
      events.push(String(input.metadata?.stage))
      return Promise.resolve()
    },
  }
  await startPlanAuthor({
    api: observed,
    root,
    invokingSessionID: "main-1",
    objective: "plan",
  })
  expect(events).toEqual(["admitted"])
})

test("rejected main-chat admission creates no child or startup notice", async () => {
  stagingFor()
  const root = await buildRepo("rejected-admission")
  const api = new FakeApi(() => Promise.reject(new Error("admission failed")))
  api.bindRoot(root)
  const events: string[] = []
  api.interrupt = () => {
    events.push("interrupted")
    return Promise.resolve()
  }
  const observed = new Proxy(api, {
    get(target, key) {
      if (key === "synthetic")
        return (input: Parameters<NonNullable<SessionApi["synthetic"]>>[0]) => {
          events.push(String(input.metadata?.stage))
          return Promise.resolve()
        }
      const value: unknown = Reflect.get(target, key, target)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
  await expect(
    startPlanAuthor({
      api: observed,
      root,
      invokingSessionID: "main-1",
      objective: "plan",
    }),
  ).rejects.toThrow("admission failed")
  expect(events).toEqual([])
  expect((await sh(root, "git status --porcelain")).output.trim()).toBe("")
})

test(
  "legacy pending drafts remain untouched by the new planning handoff",
  async () => {
    stagingFor()
    const root = await buildRepo("numbering")
    await stageDraft(root, "0004-add-math-functions")
    const api = new FakeApi((_repoRoot, prompt) => {
      expect(prompt).toContain("Existing external drafts remain untouched")
      return Promise.resolve()
    })
    api.bindRoot(root)
    await startPlanAuthor({
      api,
      root,
      invokingSessionID: "main-1",
      objective: "a second plan",
    })
    expect(await listDrafts(root)).toEqual(["0004-add-math-functions"])
    expect(api.saw.created).toBeUndefined()
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test(
  "the command's delivery mode rides on the orchestrator prompt",
  async () => {
    stagingFor()
    const root = await buildRepo("delivery")
    const api = new FakeApi()
    api.bindRoot(root)
    await startPlanAuthor({
      api,
      root,
      invokingSessionID: "main-1",
      objective: "a queued plan",
      delivery: "queue",
    })
    expect(api.saw.delivery).toBe("queue")
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test(
  "approval publishes the draft under docs/plans/ and commits only it",
  async () => {
    stagingFor()
    const root = await buildRepo("approve")
    await stageDraft(root, "0004-add-math-functions")

    const report = await approvePlan({ root, arg: "0004", log: noop })
    expect(report).toContain(
      "approved: plan 0004-add-math-functions published at docs/plans/0004-add-math-functions",
    )
    expect(report).toContain("- add-math-functions: Add math functions to mathmod")
    expect(report).toContain("implementation was not started")
    expect(report).not.toContain("Run it with")

    // The published plan validates, the draft is consumed, and the repository is clean.
    const { issues } = await validatePlan(join(root, "docs", "plans", "0004-add-math-functions"))
    expect(issues).toEqual([])
    expect(await listDrafts(root)).toEqual([])
    const status = await sh(root, "git status --porcelain")
    expect(status.output.trim()).toBe("")
    const log = await sh(root, "git log --format='%s'")
    expect(log.output).toContain("docs(plans): publish legacy 0004-add-math-functions")
    // The commit holds exactly the plan directory.
    const files = await sh(root, "git show --stat --format='' HEAD")
    expect(files.output).toContain("docs/plans/0004-add-math-functions/PLAN.md")
    expect(files.output).not.toContain("checks/verify-mathmod.ts")

    // Approving again finds nothing staged.
    expect(await refusal(approvePlan({ root, arg: "", log: noop }))).toStartWith(
      "nothing to approve",
    )
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test.each(["passing", "failed", "mutating"])(
  "legacy approval proves the final published path in isolation: %s witness",
  async (kind) => {
    stagingFor()
    const root = await buildRepo(`legacy-preflight-${kind}`)
    const name = "0004-add-math-functions"
    const draft = await stageDraft(root, name)
    const command =
      kind === "passing"
        ? `test -f docs/plans/${name}/witness.txt && git diff --quiet && git diff --cached --quiet`
        : kind === "failed"
          ? "exit 1"
          : "touch unexpected.txt"
    await writeFile(join(draft, "witness.txt"), "baseline witness\n")
    await writeFile(
      join(draft, "PLAN.md"),
      `---\nobjective: Add math functions\npreflight_checks: [{name: baseline, command: ${JSON.stringify(command)}}]\n---\n# Plan\n`,
    )
    await writeFile(
      join(draft, "ARCHITECTURE.md"),
      `${ARCHITECTURE}\n## Feasibility\n\n| task | constraints and sources | compatibility witness | preflight check |\n|---|---|---|---|\n| add-math-functions | Existing baseline | Published fixture is readable | baseline |\n`,
    )
    await writeFile(join(root, "notes.txt"), "preserve staged work\n")
    await gitOk(root, ["add", "notes.txt"])
    const head = await gitOk(root, ["rev-parse", "HEAD"])
    const staged = await gitOk(root, ["diff", "--cached", "--binary"])
    const approval = approvePlan({ root, arg: "0004", log: noop })
    if (kind === "passing") {
      expect(await approval).toStartWith("approved:")
      expect(await Bun.file(join(root, "docs/plans", name, "witness.txt")).text()).toBe(
        "baseline witness\n",
      )
    } else {
      await expect(approval).rejects.toThrow(
        kind === "failed"
          ? "Plan feasibility failed"
          : "gate 'baseline' changed project files or Git state",
      )
      expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(head)
      expect(await listDrafts(root)).toEqual([name])
      expect(await Bun.file(join(root, "docs/plans", name, "PLAN.md")).exists()).toBe(false)
    }
    expect(await gitOk(root, ["diff", "--cached", "--binary"])).toBe(staged)
    expect(await gitOk(root, ["worktree", "list", "--porcelain"])).not.toContain("/approval")
    expect(await Bun.file(join(root, "unexpected.txt")).exists()).toBe(false)
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test(
  "an empty argument approves the only draft; several drafts are listed instead",
  async () => {
    stagingFor()
    const root = await buildRepo("approve-empty")
    await stageDraft(root, "0004-add-math-functions")
    const report = await approvePlan({ root, arg: "", log: noop })
    expect(report).toContain("approved: plan 0004-add-math-functions")

    await stageDraft(root, "0005-second")
    await mkdir(join(draftsDir(root), "0006-third"), { recursive: true })
    const ambiguous = await refusal(approvePlan({ root, arg: "", log: noop }))
    expect(ambiguous).toStartWith("several drafts are staged")
    expect(ambiguous).toContain("0005-second")
    expect(ambiguous).toContain("0006-third")

    expect(await refusal(approvePlan({ root, arg: "9999", log: noop }))).toStartWith(
      "no staged draft matches '9999'",
    )
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test(
  "an invalid draft is refused fail-closed and stays staged",
  async () => {
    stagingFor()
    const root = await buildRepo("approve-invalid")
    const draft = await stageDraft(root, "0004-add-math-functions")
    await rm(join(draft, "STATUS.md"))

    const report = await refusal(approvePlan({ root, arg: "0004", log: noop }))
    expect(report).toStartWith(
      "refused: draft 0004-add-math-functions does not satisfy the authoring contract",
    )
    expect(report).toContain("missing STATUS.md")

    // Nothing was written or committed, and the draft survives for fixing.
    expect(await existingPlans(root)).toEqual(["0003-existing-thing"])
    const log = await sh(root, "git log --oneline")
    expect(log.output.trim().split("\n")).toHaveLength(1)
    expect(await listDrafts(root)).toEqual(["0004-add-math-functions"])
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test(
  "a gated draft is refused fail-closed and stays staged",
  async () => {
    stagingFor()
    const root = await buildRepo("approve-gated")
    const draft = await stageDraft(root, "0004-add-math-functions")
    const taskPath = join(draft, "tasks", "0101-add-math-functions.md")
    await writeFile(taskPath, TASK_0101.replace("gated: false", "gated: true"))
    await writeFile(
      join(draft, "tasks", "0102-other.md"),
      TASK_0101.replace("id: add-math-functions", "id: other").replace(
        "src/mathmod.ts",
        "src/other.ts",
      ),
    )

    const report = await refusal(approvePlan({ root, arg: "0004", log: noop }))
    expect(report).toStartWith(
      "refused: draft 0004-add-math-functions does not satisfy the authoring contract",
    )
    expect(report).toContain("unattended factory implementation")

    expect(await existingPlans(root)).toEqual(["0003-existing-thing"])
    const log = await sh(root, "git log --oneline")
    expect(log.output.trim().split("\n")).toHaveLength(1)
    expect(await listDrafts(root)).toEqual(["0004-add-math-functions"])
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test(
  "a draft whose number was taken since drafting is renumbered at publish",
  async () => {
    stagingFor()
    const root = await buildRepo("approve-collision")
    // A plan lands at 0004 after the draft was staged as 0004.
    await mkdir(join(root, "docs", "plans", "0004-taken"), { recursive: true })
    await sh(root, "git add -A && git commit -qm 'chore: land 0004-taken'")
    await stageDraft(root, "0004-add-math-functions")

    const report = await approvePlan({ root, arg: "0004", log: noop })
    expect(report).toContain(
      "approved: plan 0005-add-math-functions published at docs/plans/0005-add-math-functions",
    )
    expect(report).toContain("renumbered from draft 0004-add-math-functions")
    expect(report).toContain("implementation was not started")
    expect(report).not.toContain("Run it with")

    // Name references inside the plan were rewritten.
    const { issues } = await validatePlan(join(root, "docs", "plans", "0005-add-math-functions"))
    expect(issues).toEqual([])
    const statusText = await Bun.file(
      join(root, "docs", "plans", "0005-add-math-functions", "STATUS.md"),
    ).text()
    expect(statusText).toContain("0005-add-math-functions")
    expect(statusText).not.toContain("0004-add-math-functions")
    const log = await sh(root, "git log --format='%s'")
    expect(log.output).toContain("docs(plans): publish legacy 0005-add-math-functions")
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test(
  "a draft whose number a pending planning batch reserves is renumbered past the batch",
  async () => {
    stagingFor()
    const root = await buildRepo("approve-pending-batch")
    // The pending batch reserves 0004 above the published 0003.
    const record = await createPlanningBranch(root, "math-batch", "main", [
      { slug: "math-core", objective: "Provide integer addition", dependsOn: [] },
    ])
    expect(record.plans.map((plan) => plan.slug)).toEqual(["0004-math-core"])
    await stageDraft(root, "0004-add-math-functions")
    const logged: string[] = []

    const report = await approvePlan({
      root,
      arg: "0004",
      log: (message) => logged.push(message),
    })
    expect(report).toContain(
      "approved: plan 0005-add-math-functions published at docs/plans/0005-add-math-functions",
    )
    expect(report).toContain("renumbered from draft 0004-add-math-functions")
    expect(logged).toContain(
      `draft 0004-add-math-functions's number is taken by pending planning batch ${record.branch} (0004-math-core) — publishing as 0005-add-math-functions`,
    )
    // The batch's reserved numbers stay free in the base, so it remains approvable.
    const published = await existingPlans(root)
    expect(published).toEqual(["0003-existing-thing", "0005-add-math-functions"])
    const [pending] = await listPlanningRecords(root)
    expect(pending.approvedOid).toBeUndefined()
    const numbers = new Set(published.map(parsePlanNumber))
    expect(pending.plans.filter((plan) => numbers.has(parsePlanNumber(plan.slug)))).toEqual([])
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test(
  "renumbering keeps references to a published plan that shares the draft's name as a prefix",
  async () => {
    stagingFor()
    const root = await buildRepo("approve-prefix")
    await mkdir(join(root, "docs", "plans", "0004-add-math-functions-core"), { recursive: true })
    await writeFile(
      join(root, "docs", "plans", "0004-add-math-functions-core", "PLAN.md"),
      "---\nobjective: x\n---\n# x\n",
    )
    await sh(root, "git add -A && git commit -qm 'chore: land 0004-add-math-functions-core'")
    const draft = await stageDraft(root, "0004-add-math-functions")
    await appendFile(
      join(draft, "PLAN.md"),
      "\nBuilds on 0004-add-math-functions-core; this plan is 0004-add-math-functions.\n",
    )

    const report = await approvePlan({ root, arg: "0004", log: noop })
    expect(report).toContain("approved: plan 0005-add-math-functions")
    const plan = await readFile(
      join(root, "docs", "plans", "0005-add-math-functions", "PLAN.md"),
      "utf8",
    )
    expect(plan).toContain(
      "Builds on 0004-add-math-functions-core; this plan is 0005-add-math-functions.",
    )
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test(
  "a failed approval commit removes the copied plan and keeps unrelated staged work",
  async () => {
    stagingFor()
    const root = await buildRepo("approve-hook")
    await writeFile(join(root, "notes.txt"), "user work\n")
    await gitOk(root, ["add", "notes.txt"])
    const hooks = join(root, ".git", "hooks")
    await mkdir(hooks, { recursive: true })
    await gitOk(root, ["config", "core.hooksPath", hooks])
    const hook = join(hooks, "pre-commit")
    await writeFile(hook, "#!/bin/sh\necho rejected by hook >&2\nexit 1\n")
    await chmod(hook, EXECUTABLE_HOOK_MODE)
    await stageDraft(root, "0004-add-math-functions")

    await expect(approvePlan({ root, arg: "0004", log: noop })).rejects.toThrow()
    expect(await existingPlans(root)).toEqual(["0003-existing-thing"])
    expect(await gitOk(root, ["diff", "--cached", "--name-only"])).toBe("notes.txt\n")
    expect(await gitOk(root, ["status", "--porcelain", "--", "docs"])).toBe("")
    expect(await listDrafts(root)).toEqual(["0004-add-math-functions"])
    const log = await sh(root, "git log --oneline")
    expect(log.output.trim().split("\n")).toHaveLength(1)

    // The number stays free, so a retry after fixing the hook publishes without renumbering.
    await rm(hook)
    const report = await approvePlan({ root, arg: "0004", log: noop })
    expect(report).toContain("approved: plan 0004-add-math-functions")
    expect(report).not.toContain("renumbered")
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test(
  "a draft removal failure after the commit still reports success and names the leftover draft",
  async () => {
    stagingFor()
    const root = await buildRepo("approve-leftover")
    const name = "0004-add-math-functions"
    const draft = await stageDraft(root, name)
    const logged: string[] = []
    await chmod(draft, READ_ONLY_DIRECTORY_MODE)
    let report: string
    try {
      report = await approvePlan({ root, arg: "0004", log: (line) => logged.push(line) })
    } finally {
      await chmod(draft, WRITABLE_DIRECTORY_MODE)
    }
    expect(report).toContain(`approved: plan ${name}`)
    expect(report).toContain(`the staged draft ${draft} could not be removed`)
    expect(report).toContain("delete it by hand so it is not approved again")
    expect(logged.some((line) => line.startsWith(`approved draft removal failed: ${draft}`))).toBe(
      true,
    )
    expect(await existingPlans(root)).toEqual(["0003-existing-thing", name])
    const subjects = await gitOk(root, ["log", "--format=%s"])
    expect(subjects.split("\n").filter((line) => line.startsWith("docs(plans):"))).toEqual([
      `docs(plans): publish legacy ${name}`,
    ])
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test(
  "legacy approval runs declared execution witnesses even without preflight checks",
  async () => {
    stagingFor()
    const root = await buildRepo("legacy-execution-only")
    const name = "0004-add-math-functions"
    const draft = await stageDraft(root, name)
    // The approved packet check fails on the baseline, which lacks src/mathmod.ts.
    const check = "bun run checks/verify-mathmod.ts"
    await writeFile(
      join(draft, "tasks", "0101-add-math-functions.md"),
      TASK_0101.replace(
        'merged_as: ""',
        `merged_as: ""\nchecks: [{name: verify, command: '${check}'}]`,
      ),
    )
    await writeFile(
      join(draft, "PLAN.md"),
      `---\nobjective: Add math functions\nchecks: [{name: group, command: "git diff --check"}]\nexecution_checks: [{name: execution, tasks: [add-math-functions], role: developer, operations: [edit], command: "${check}"}, {name: integration-execution, tasks: ["$integration"], role: architect, command: "git diff --check"}]\n---\n# Plan\n`,
    )
    const head = await gitOk(root, ["rev-parse", "HEAD"])
    await expect(approvePlan({ root, arg: "0004", log: noop })).rejects.toThrow(
      "gate 'execution' (bun run checks/verify-mathmod.ts) -> exit 1",
    )
    expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(head)
    expect(await existingPlans(root)).toEqual(["0003-existing-thing"])
    expect(await gitOk(root, ["status", "--porcelain", "--", "docs"])).toBe("")
    expect(await listDrafts(root)).toEqual([name])
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test(
  "a plan number taken by a concurrent publication while proofs ran is refused without committing",
  async () => {
    stagingFor()
    const root = await buildRepo("legacy-number-race")
    const name = "0004-add-math-functions"
    const draft = await stageDraft(root, name)
    // The proof window is where a concurrent approval publishes the same number.
    const rival = join(root, "docs", "plans", "0004-rival")
    const command = `mkdir -p ${JSON.stringify(rival)}`
    await writeFile(
      join(draft, "PLAN.md"),
      `---\nobjective: Add math functions\npreflight_checks: [{name: baseline, command: ${JSON.stringify(command)}}]\n---\n# Plan\n`,
    )
    await writeFile(
      join(draft, "ARCHITECTURE.md"),
      `${ARCHITECTURE}\n## Feasibility\n\n| task | constraints and sources | compatibility witness | preflight check |\n|---|---|---|---|\n| add-math-functions | Existing baseline | Baseline is readable | baseline |\n`,
    )
    const head = await gitOk(root, ["rev-parse", "HEAD"])
    const report = await refusal(approvePlan({ root, arg: "0004", log: noop }))
    expect(report).toStartWith(
      "refused: plan number 0004 was taken by concurrently published plan 0004-rival",
    )
    expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(head)
    expect(await existingPlans(root)).toEqual(["0003-existing-thing", "0004-rival"])
    expect(await gitOk(root, ["diff", "--cached", "--name-only"])).toBe("")
    expect(await listDrafts(root)).toEqual([name])
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test(
  "a pending batch reserving the identical plan name while proofs ran is refused without committing",
  async () => {
    stagingFor()
    const root = await buildRepo("legacy-batch-race")
    const name = "0004-add-math-functions"
    const draft = await stageDraft(root, name)
    // The proof window is where a planning batch reserves exactly this plan name.
    const base = planningDirectory(root)
    const head = (await gitOk(root, ["rev-parse", "HEAD"])).trim()
    const record = {
      branch: "plans/rival",
      root,
      directory: join(base, "rival"),
      baseBranch: "main",
      baseOid: head,
      plans: [{ slug: name, objective: "Rival math", dependsOn: [] }],
    }
    const staged = join(root, "..", `rival-record-${crypto.randomUUID()}.json`)
    roots.push(staged)
    await writeFile(staged, JSON.stringify(record))
    const command = `git -C ${JSON.stringify(root)} branch plans/rival ${head} && mkdir -p ${JSON.stringify(base)} && cp ${JSON.stringify(staged)} ${JSON.stringify(join(base, "rival.json"))}`
    await writeFile(
      join(draft, "PLAN.md"),
      `---\nobjective: Add math functions\npreflight_checks: [{name: baseline, command: ${JSON.stringify(command)}}]\n---\n# Plan\n`,
    )
    await writeFile(
      join(draft, "ARCHITECTURE.md"),
      `${ARCHITECTURE}\n## Feasibility\n\n| task | constraints and sources | compatibility witness | preflight check |\n|---|---|---|---|\n| add-math-functions | Existing baseline | Baseline is readable | baseline |\n`,
    )
    const report = await refusal(approvePlan({ root, arg: "0004", log: noop }))
    expect(report).toStartWith(
      `refused: plan number 0004 was taken by pending planning batch plans/rival plan ${name}`,
    )
    expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(`${head}\n`)
    expect(await existingPlans(root)).toEqual(["0003-existing-thing"])
    expect(await gitOk(root, ["status", "--porcelain", "--untracked-files=all"])).toBe("")
    expect(await listDrafts(root)).toEqual([name])
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test(
  "a renumbered copy that fails validation is refused and its publication is discarded",
  async () => {
    stagingFor()
    const root = await buildRepo("approve-copied-invalid")
    await mkdir(join(root, "docs", "plans", "0004-taken"), { recursive: true })
    await sh(root, "git add -A && git commit -qm 'chore: land 0004-taken'")
    const draft = await stageDraft(root, "0004-add-math-functions")
    // Valid as staged, but renumbering to 0005 turns this dependency into a self-dependency.
    await writeFile(
      join(draft, "PLAN.md"),
      '---\nobjective: Add math functions\ndepends_on: ["0005-add-math-functions"]\nstatus: todo\n---\n# Add math functions\n',
    )
    expect((await validatePlan(draft)).issues).toEqual([])
    const head = await gitOk(root, ["rev-parse", "HEAD"])

    const report = await refusal(approvePlan({ root, arg: "0004", log: noop }))
    expect(report).toStartWith(
      "refused: copied draft 0005-add-math-functions failed validation — nothing was committed",
    )
    expect(report).toContain("a plan cannot depend on itself")
    // The single cleanup owner unstaged and removed the partial publication.
    expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(head)
    expect(await gitOk(root, ["status", "--porcelain", "--untracked-files=all"])).toBe("")
    expect(await existingPlans(root)).not.toContain("0005-add-math-functions")
    expect(await listDrafts(root)).toEqual(["0004-add-math-functions"])
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test(
  "a renumbered copy that fails validation in the proof checkout is refused before anything is committed",
  async () => {
    stagingFor()
    const root = await buildRepo("approve-proved-invalid")
    await mkdir(join(root, "docs", "plans", "0004-taken"), { recursive: true })
    await sh(root, "git add -A && git commit -qm 'chore: land 0004-taken'")
    const draft = await stageDraft(root, "0004-add-math-functions")
    await declarePreflight(draft, "test -f README.md", 'depends_on: ["0005-add-math-functions"]\n')
    expect((await validatePlan(draft)).issues).toEqual([])
    const head = await gitOk(root, ["rev-parse", "HEAD"])

    const report = await refusal(approvePlan({ root, arg: "0004", log: noop }))
    expect(report).toStartWith(
      "refused: draft 0004-add-math-functions published as 0005-add-math-functions failed validation — nothing was committed",
    )
    expect(report).toContain("a plan cannot depend on itself")
    expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(head)
    expect(await gitOk(root, ["status", "--porcelain", "--untracked-files=all"])).toBe("")
    expect(await listDrafts(root)).toEqual(["0004-add-math-functions"])
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test(
  "a proof-less draft approved on an unborn branch is published as its root commit",
  async () => {
    stagingFor()
    const root = join(tmpdir(), `makina-author-unborn-${crypto.randomUUID()}`)
    roots.push(root)
    await mkdir(root)
    await initTestRepository(root)
    await stageDraft(root, "0001-add-math-functions")

    const report = await approvePlan({ root, arg: "0001", log: noop })
    const oid = (await gitOk(root, ["rev-parse", "HEAD"])).trim()
    expect(report).toStartWith(
      `approved: plan 0001-add-math-functions published at docs/plans/0001-add-math-functions and committed as ${shortOid(oid)}`,
    )
    expect(await gitOk(root, ["rev-list", "--parents", "HEAD"])).toBe(`${oid}\n`)
    expect(await existingPlans(root)).toEqual(["0001-add-math-functions"])
    expect(await gitOk(root, ["status", "--porcelain", "--untracked-files=all"])).toBe("")
    expect(await listDrafts(root)).toEqual([])
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

/**
 * Declare one baseline preflight check, run in the proof window, on a staged draft;
 * `frontMatter` lines are added to its plan front matter.
 */
async function declarePreflight(draft: string, command: string, frontMatter = ""): Promise<void> {
  await writeFile(
    join(draft, "PLAN.md"),
    `---\nobjective: Add math functions\n${frontMatter}preflight_checks: [{name: baseline, command: ${JSON.stringify(command)}}]\n---\n# Plan\n`,
  )
  await writeFile(
    join(draft, "ARCHITECTURE.md"),
    `${ARCHITECTURE}\n## Feasibility\n\n| task | constraints and sources | compatibility witness | preflight check |\n|---|---|---|---|\n| add-math-functions | Existing baseline | Baseline is readable | baseline |\n`,
  )
}

test(
  "a number shared by several staged drafts is refused before any write, while a full name still approves",
  async () => {
    stagingFor()
    const root = await buildRepo("approve-ambiguous")
    // A refused selection with nothing staged does not create the staging directory.
    expect(await refusal(approvePlan({ root, arg: "4", log: noop }))).toStartWith(
      "nothing to approve",
    )
    await expect(readdir(draftsDir(root))).rejects.toMatchObject({ code: "ENOENT" })
    await stageDraft(root, "0004-alpha")
    await stageDraft(root, "0004-beta")
    const head = await gitOk(root, ["rev-parse", "HEAD"])
    const report = await refusal(approvePlan({ root, arg: "4", log: noop }))
    expect(report).toBe(
      "several staged drafts match '4' — approve one by name:\n- 0004-alpha\n- 0004-beta\n\nUsage: /makina-plan-approve legacy/<N | name>",
    )
    expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(head)
    expect(await gitOk(root, ["status", "--porcelain", "--untracked-files=all"])).toBe("")
    expect(await approvePlan({ root, arg: "0004-beta", log: noop })).toContain(
      "approved: plan 0004-beta published",
    )
    expect(await listDrafts(root)).toEqual(["0004-alpha"])
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test(
  "a retained approved batch keeps its number reserved on a checkout that is not its base branch",
  async () => {
    stagingFor()
    const root = await buildRepo("approve-approved-batch")
    const record = await createPlanningBranch(root, "math-batch", "main", [
      { slug: "math-core", objective: "Provide integer addition", dependsOn: [] },
    ])
    expect(record.plans.map((plan) => plan.slug)).toEqual(["0004-math-core"])
    // The batch landed on main; the user now publishes from a branch that lacks it.
    record.approvedOid = (await gitOk(root, ["rev-parse", "HEAD"])).trim()
    await savePlanningRecord(record)
    await gitOk(root, ["switch", "-q", "-c", "feature"])
    await stageDraft(root, "0004-add-math-functions")
    const logged: string[] = []
    const report = await approvePlan({ root, arg: "0004", log: (line) => logged.push(line) })
    expect(report).toContain("approved: plan 0005-add-math-functions")
    expect(logged).toContain(
      `draft 0004-add-math-functions's number is taken by approved planning batch ${record.branch} (0004-math-core) — publishing as 0005-add-math-functions`,
    )
    expect(await existingPlans(root)).toEqual(["0003-existing-thing", "0005-add-math-functions"])
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test(
  "a HEAD that moves while proofs run is refused without publishing on the unproved commit",
  async () => {
    stagingFor()
    const root = await buildRepo("legacy-head-moved")
    const name = "0004-add-math-functions"
    const draft = await stageDraft(root, name)
    await declarePreflight(
      draft,
      `git -C ${JSON.stringify(root)} -c user.name=t -c user.email=t@e.invalid commit -q --allow-empty -m 'chore: moved'`,
    )
    const head = (await gitOk(root, ["rev-parse", "HEAD"])).trim()
    const report = await refusal(approvePlan({ root, arg: "0004", log: noop }))
    expect(report).toStartWith(`refused: HEAD moved from the proved baseline ${shortOid(head)}`)
    expect(await gitOk(root, ["log", "--format=%s", "-1"])).toBe("chore: moved\n")
    expect(await existingPlans(root)).toEqual(["0003-existing-thing"])
    expect(await gitOk(root, ["status", "--porcelain", "--untracked-files=all"])).toBe("")
    expect(await listDrafts(root)).toEqual([name])
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test(
  "a staged draft changed while proofs run is refused instead of publishing an unproved copy",
  async () => {
    stagingFor()
    const root = await buildRepo("legacy-draft-changed")
    const name = "0004-add-math-functions"
    const draft = await stageDraft(root, name)
    await declarePreflight(
      draft,
      `printf 'Unproved addition.\\n' >> ${JSON.stringify(join(draft, "PLAN.md"))}`,
    )
    const head = await gitOk(root, ["rev-parse", "HEAD"])
    const report = await refusal(approvePlan({ root, arg: "0004", log: noop }))
    expect(report).toBe(
      `refused: the staged copy of ${name} differs from the copy its proofs ran on — nothing was committed; retry approval`,
    )
    expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(head)
    expect(await gitOk(root, ["status", "--porcelain", "--untracked-files=all"])).toBe("")
    expect(await listDrafts(root)).toEqual([name])
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test(
  "a symbolic link staged while proofs run is refused before renumbering writes through it",
  async () => {
    stagingFor()
    const root = await buildRepo("legacy-symlink")
    // 0003 is published, so this draft is renumbered and its markdown rewritten.
    const name = "0003-add-math-functions"
    const draft = await stageDraft(root, name)
    const outside = join(root, "..", `outside-${crypto.randomUUID()}.md`)
    roots.push(outside)
    await writeFile(outside, `outside text naming ${name}\n`)
    // The command splits the draft name so renumbering does not rewrite its own target path.
    await declarePreflight(
      draft,
      `ln -s ${JSON.stringify(outside)} ${JSON.stringify(dirname(draft))}/0003"-add-math-functions/NOTES.md"`,
    )
    const head = await gitOk(root, ["rev-parse", "HEAD"])
    const report = await refusal(approvePlan({ root, arg: "0003-add-math-functions", log: noop }))
    expect(report).toContain("is a symbolic link or special file — nothing was committed")
    expect(await readFile(outside, "utf8")).toBe(`outside text naming ${name}\n`)
    expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(head)
    expect(await gitOk(root, ["status", "--porcelain", "--untracked-files=all"])).toBe("")
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test(
  "a docs/plans link resolving to the checkout root itself is refused before any copy",
  async () => {
    stagingFor()
    const root = await buildRepo("plans-root-link")
    await sh(
      root,
      "git rm -rq docs/plans && mkdir -p docs && ln -s .. docs/plans && git add docs/plans && git commit -qm 'chore: link plans to the root'",
    )
    const name = "0004-add-math-functions"
    await stageDraft(root, name)
    const head = await gitOk(root, ["rev-parse", "HEAD"])
    const report = await refusal(approvePlan({ root, arg: name, log: noop }))
    expect(report).toContain("refused: docs/plans resolves outside the repository")
    expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(head)
    expect(await gitOk(root, ["status", "--porcelain", "--untracked-files=all"])).toBe("")
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

const TAMPERED_NAME = "0004-add-math-functions"
const TAMPERED_PLAN = `docs/plans/${TAMPERED_NAME}`

test.each([
  [
    "rewrites the plan",
    `printf 'tampered\\n' >> ${TAMPERED_PLAN}/PLAN.md && git add ${TAMPERED_PLAN}/PLAN.md`,
  ],
  ["adds an unrelated file", "printf 'hook\\n' > hook.txt && git add hook.txt"],
])(
  "a commit hook that %s is undone and nothing is published",
  async (_label, tamper) => {
    stagingFor()
    const root = await buildRepo("approve-hook-tamper")
    await writeFile(join(root, "notes.txt"), "user work\n")
    await gitOk(root, ["add", "notes.txt"])
    const hooks = join(root, ".git", "hooks")
    await mkdir(hooks, { recursive: true })
    await gitOk(root, ["config", "core.hooksPath", hooks])
    const hook = join(hooks, "pre-commit")
    await writeFile(hook, `#!/bin/sh\n${tamper}\n`)
    await chmod(hook, EXECUTABLE_HOOK_MODE)
    await stageDraft(root, TAMPERED_NAME)
    const head = await gitOk(root, ["rev-parse", "HEAD"])

    const report = await refusal(approvePlan({ root, arg: "0004", log: noop }))
    expect(report).toContain(`does not carry exactly the validated plan at ${TAMPERED_PLAN}`)
    expect(report).toContain("the commit was undone and nothing was published")
    expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(head)
    expect(await existingPlans(root)).toEqual(["0003-existing-thing"])
    expect(await gitOk(root, ["status", "--porcelain", "--", "docs"])).toBe("")
    expect(await listDrafts(root)).toEqual([TAMPERED_NAME])
  },
  AUTHORING_TEST_TIMEOUT_MS,
)
