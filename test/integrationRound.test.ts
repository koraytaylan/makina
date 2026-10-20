import { afterEach, expect, test } from "bun:test"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { loadCheckpoint } from "../src/checkpoint.ts"
import { parseFactoryConfig } from "../src/config.ts"
import type { FactoryDeps, IntegrationRoundOptions } from "../src/factoryContext.ts"
import { revParse } from "../src/git.ts"
import { integrationReviewRound } from "../src/integrationRound.ts"
import { loadPlan } from "../src/plan.ts"
import type { SessionApi } from "../src/sessions.ts"
import type { Checkpoint } from "../src/types.ts"

const run = promisify(execFile)
const PLAN_REL = join("docs", "plans", "0001-only-task")
const TASK = `---
id: only-task
title: "Only task"
workstream: "0001"
kind: task
depends_on: []
gated: false
touches:
  - src/only.ts
status: todo
merged_as: ""
checks: [{name: whitespace, command: "git diff --check"}]
---
# Only task

**Steps:**
1. Create \`src/only.ts\`.

- **Done when:** \`git diff --check\` exits 0. [INV-1]
`

const ARCHITECTURE =
  "# Architecture\n\n## Invariants\n\n| id | invariant | guards | enforced at |\n|---|---|---|---|\n| INV-1 | the module stays whitespace clean | `src/only.ts` | git diff --check |\n\n## State\n\nNone — nothing.\n\n## Untrusted inputs\n\nNone — nothing.\n"

const BASE_CONFIG = 'base_branch = "main"\n'
const BYPRODUCT_GATE = `${BASE_CONFIG}\n[[gates]]\nname = "byproduct"\nscope = "integration"\ncommand = "printf byproduct > gate-byproduct.txt"\n`
/** Untracked work the host never authored, present before the gate sweep. */
const FOREIGN_FILE = "foreign-edit.txt"

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

/** A session API that fails every role request: no reviewer may start in these rounds. */
function noSessionApi(spawned: string[]): SessionApi {
  const refuse = (name: string) => () => {
    spawned.push(name)
    return Promise.reject(new Error(`unexpected session request: ${name}`))
  }
  return {
    create: refuse("create"),
    get: refuse("get"),
    remove: refuse("remove"),
    prompt: refuse("prompt"),
    wait: refuse("wait"),
    context: refuse("context"),
  }
}

/** A committed repository whose plan branch head is still the run base. */
async function unchangedPlanBranch(configText = BASE_CONFIG): Promise<{
  options: IntegrationRoundOptions
  spawned: string[]
  logs: string[]
}> {
  const root = await mkdtemp(join(tmpdir(), "makina-integration-round-"))
  roots.push(root)
  const planDir = join(root, PLAN_REL)
  await mkdir(join(planDir, "tasks"), { recursive: true })
  await writeFile(join(root, ".gitignore"), ".makina/\n")
  await writeFile(
    join(planDir, "PLAN.md"),
    `---\nchecks: [{name: integration-whitespace, command: "git diff --check"}]\n---\n# Only task plan\n`,
  )
  await writeFile(join(planDir, "ARCHITECTURE.md"), ARCHITECTURE)
  await writeFile(join(planDir, "STATUS.md"), "---\nstatus: todo\n---\n# Plan 0001 — status\n")
  await writeFile(join(planDir, "tasks", "0101-only-task.md"), TASK)
  const git = (...args: string[]) => run("git", args, { cwd: root })
  await git("init", "-q", "-b", "main")
  await git("config", "user.email", "t@e.invalid")
  await git("config", "user.name", "test")
  await git("add", "-A")
  await git("commit", "-qm", "chore: plan fixture")
  const plan = await loadPlan(planDir)
  plan.relPath = PLAN_REL
  const base = await revParse(root, "HEAD")
  const checkpoint: Checkpoint = {
    slug: plan.slug,
    planDir: PLAN_REL,
    baseBranch: "main",
    base,
    phase: "integrating",
    planBranch: "main",
    integrationWorktree: root,
    startedAt: 0,
    updatedAt: 0,
    integration: { rounds: 0, stalled: 0 },
    tasks: {},
  }
  const spawned: string[] = []
  const logs: string[] = []
  const deps: FactoryDeps = {
    api: noSessionApi(spawned),
    root,
    plan,
    config: parseFactoryConfig(configText),
    invokingSessionID: "fake-parent",
    log: (message) => logs.push(message),
  }
  const progress = checkpoint.integration ?? { rounds: 0, stalled: 0 }
  return {
    options: { deps, checkpoint, integrationWorktree: root, round: 1, failures: {}, progress },
    spawned,
    logs,
  }
}

test("an integration head equal to the run base blocks instead of accepting unreviewed", async () => {
  const { options, spawned, logs } = await unchangedPlanBranch()
  const head = await revParse(options.integrationWorktree, "HEAD")
  expect(head).toBe(options.checkpoint.base)
  expect(await integrationReviewRound(options)).toEqual({
    kind: "blocked",
    detail:
      "round 1: the integration head equals the run base; there is no reviewed implementation to accept",
  })
  // No reviewer or fixer was started, and nothing was recorded as reviewed.
  expect(spawned).toEqual([])
  expect(logs.some((line) => line.includes("ACCEPT"))).toBe(false)
  expect(options.progress.reviewedHead).toBeUndefined()
  expect(
    (await loadCheckpoint(options.deps.root, options.checkpoint.slug))?.integration?.reviewedHead,
  ).toBeUndefined()
  expect(await revParse(options.integrationWorktree, "HEAD")).toBe(head)
})

test("a gate mutation on an already dirty checkout blocks because it cannot be restored", async () => {
  const { options, spawned } = await unchangedPlanBranch(BYPRODUCT_GATE)
  const root = options.integrationWorktree
  await writeFile(join(root, FOREIGN_FILE), "not host authored\n")
  const head = await revParse(root, "HEAD")
  const outcome = await integrationReviewRound(options)
  expect(outcome.kind).toBe("blocked")
  const detail = outcome.kind === "blocked" ? outcome.detail : ""
  expect(detail).toContain("integration gate(s) 'byproduct' changed project files or Git state")
  expect(detail).toContain("gate-byproduct.txt")
  expect(detail).toEndWith(
    "The host could not restore the pre-gate checkout, so gate byproducts cannot be separated from product edits; refusing review and fix passes.",
  )
  // Nothing was discarded, committed or reviewed: the foreign edit survives for the user.
  expect(spawned).toEqual([])
  expect(await revParse(root, "HEAD")).toBe(head)
  expect(await readFile(join(root, FOREIGN_FILE), "utf8")).toBe("not host authored\n")
})

test("a checkout that is still dirty after passing gates blocks before any reviewer is pinned", async () => {
  const { options, spawned } = await unchangedPlanBranch()
  const root = options.integrationWorktree
  await writeFile(join(root, FOREIGN_FILE), "not host authored\n")
  const head = await revParse(root, "HEAD")
  expect(await integrationReviewRound(options)).toEqual({
    kind: "blocked",
    detail:
      "round 1: the integration checkout was not clean after its gates passed, before any reviewer started; refusing to pin a review or commit uncommitted changes the host did not author",
  })
  expect(spawned).toEqual([])
  expect(await revParse(root, "HEAD")).toBe(head)
  expect(await readFile(join(root, FOREIGN_FILE), "utf8")).toBe("not host authored\n")
})
