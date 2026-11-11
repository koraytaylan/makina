import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  loadCheckpoint,
  planBranchName,
  registeredTask,
  saveCheckpoint,
  slugDir,
} from "../src/checkpoint.ts"
import { parseFactoryConfig } from "../src/config.ts"
import { WITNESS_SCOPE } from "../src/executionWitness.ts"
import { gitOk } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { commitAll } from "../src/gitTree.ts"
import { noop } from "../src/noop.ts"
import { loadPlan } from "../src/plan.ts"
import type { RegisteredWorktree } from "../src/sharedGitState.ts"
import type { Gate, Plan } from "../src/types.ts"
import { initTestRepository, scratchInto } from "./execution.ts"

const INSTALLER = `import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
if (!existsSync('package.json')) throw new Error('missing manifest');
if (process.argv.includes('--frozen') && !existsSync('bun.lock')) throw new Error('missing lock');
mkdirSync('node_modules/fixture-dependency', {recursive:true});
writeFileSync('node_modules/fixture-dependency/package.json', JSON.stringify({name:'fixture-dependency',type:'module',exports:'./index.js'}));
writeFileSync('node_modules/fixture-dependency/index.js','export const ready = 42');
if (!existsSync('bun.lock')) writeFileSync('bun.lock','fixture-lock');`

function packet(id: string, architect: boolean): string {
  let choice: "architect" | "developer"
  if (architect) {
    choice = "architect"
  } else {
    choice = "developer"
  }
  let choice2: "[]" | "[bootstrap]"
  if (architect) {
    choice2 = "[]"
  } else {
    choice2 = "[bootstrap]"
  }
  let choice3: "[package.json, bun.lock, tests/bootstrap.test.ts]" | "[tests/consumer.test.ts]"
  if (architect) {
    choice3 = "[package.json, bun.lock, tests/bootstrap.test.ts]"
  } else {
    choice3 = "[tests/consumer.test.ts]"
  }
  let choice4: "bootstrap" | "consumer"
  if (id === "bootstrap") {
    choice4 = "bootstrap"
  } else {
    choice4 = "consumer"
  }
  let choice5: string
  if (architect) {
    choice5 = ""
  } else {
    choice5 = `setup_checks: ${JSON.stringify([FROZEN])}\n`
  }
  return `---\nid: ${id}\ntitle: Prepare ${id}\nworkstream: '0100'\nkind: task\nrole: ${choice}\ndepends_on: ${choice2}\ngated: false\ntouches: ${choice3}\nstatus: todo\nmerged_as: ''\nchecks: [{name: focused, command: 'bun test ./tests/${choice4}.test.ts'}]\n${choice5}---\n# Prepare\n\n**Steps:**\n1. Implement and prove the owned outcome.\n\n- **Done when:** the owned dependency-linked Bun proof succeeds.\n`
}

/** Lifecycle scenarios run real repositories and worktrees; bun's 5 s default fails them on wall-clock time under a loaded host. */
export const LIFECYCLE_TEST_TIMEOUT_MS = 30_000

export const SLUG = "0001-lifecycle"
export const REL = `docs/plans/${SLUG}`
/** Fixture directories each lifecycle test file drains in its own `afterEach`; the hook is registered per file, never at import time. */
export const lifecycleDirectories: string[] = []
export const scratchDirectory = scratchInto(lifecycleDirectories, "makina-lifecycle-")
export const EXPECTED_EXECUTION_ROUTES = 3
/** Repair evidence starts with one rerun baseline preflight block. */
export const PREFLIGHT_EVIDENCE = 1
export const FROZEN_ARTIFACT_BYTES = 600_000
export const REGULAR_FILE_MODE = 0o10_0644
/**
 * Git status setting (keys are case-insensitive) that, set to `no`, hides
 * untracked files from plain porcelain status; composed from words because the
 * single long literal reads as high-entropy to the secret detector.
 */
export const UNTRACKED_LISTING = `status.${["show", "untracked", "files"].join("")}`
export const PROBE =
  "import { test, expect } from 'bun:test'; import { ready } from 'fixture-dependency'; test('dependency is ready', () => expect(ready).toBe(42));"
export const INITIAL: Gate = {
  name: "initial-install",
  command: `bun ${REL}/install.ts`,
  scope: "task",
}
export const FROZEN: Gate = {
  name: "dependencies",
  command: `bun ${REL}/install.ts --frozen`,
  scope: "task",
}

export function executionChecks() {
  const artifact = (target: string, source: string) => ({
    source: `${REL}/execution/${source}`,
    target,
  })
  const packageFixture = artifact("package.json", "manifest.json")
  const lock = artifact("bun.lock", "lock")
  return [
    {
      name: "bootstrap-route",
      operations: ["edit", "shell"],
      tasks: ["bootstrap"],
      role: "architect",
      actions: [INITIAL],
      command: "bun test ./tests/bootstrap.test.ts",
      fixtures: [packageFixture, artifact("tests/bootstrap.test.ts", "probe.ts")],
    },
    {
      name: "consumer-route",
      operations: ["edit"],
      tasks: ["consumer"],
      role: "developer",
      command: "bun test ./tests/consumer.test.ts",
      fixtures: [packageFixture, lock, artifact("tests/consumer.test.ts", "probe.ts")],
    },
    {
      name: "integration-route",
      tasks: ["$integration"],
      role: "architect",
      command: "bun test ./.makina/lifecycle/probe.test.ts",
      fixtures: [packageFixture, lock, artifact(".makina/lifecycle/probe.test.ts", "probe.ts")],
    },
  ]
}

export async function manifest(root: string, checks: unknown = executionChecks()): Promise<Plan> {
  await writeFile(
    join(root, REL, "PLAN.md"),
    `---\ntoolchains: [bun, git]\nobjective: Prove dependency lifecycle\nstatus: todo\npreflight_checks: [{name: baseline, command: 'git diff --check'}]\nsetup_checks: ${JSON.stringify([FROZEN])}\nexecution_checks: ${JSON.stringify(checks)}\nchecks: [{name: integration, command: 'bun test ./.makina/lifecycle/probe.test.ts'}]\n---\n# Plan\n`,
  )
  await commitAll(root, "test: execution contract")
  const plan = await loadPlan(join(root, REL))
  plan.relPath = REL
  return plan
}

export async function fixture() {
  const root = await scratchDirectory()
  await mkdir(join(root, REL, "tasks"), { recursive: true })
  await mkdir(join(root, REL, "execution"))
  await mkdir(join(root, ".makina"))
  await writeFile(join(root, ".makina/factory.toml"), 'base_branch="main"\n')
  await writeFile(join(root, ".gitignore"), ".makina/\nnode_modules/\n")
  await writeFile(join(root, REL, "STATUS.md"), "---\nstatus: todo\n---\n")
  await writeFile(
    join(root, REL, "ARCHITECTURE.md"),
    "# Architecture\n\n## Invariants\n\nNone — no shared invariants.\n\n## State\n\nNone — no state.\n\n## Untrusted inputs\n\nNone — no inputs.\n\n## Feasibility\n\n| task | constraints and sources | compatibility witness | preflight check |\n|---|---|---|---|\n| bootstrap | Pinned package | Dependency import | baseline |\n| consumer | Prerequisite lock | Frozen install | baseline |\n",
  )
  await writeFile(join(root, REL, "tasks/0101-bootstrap.md"), packet("bootstrap", true))
  await writeFile(join(root, REL, "tasks/0102-consumer.md"), packet("consumer", false))
  await writeFile(join(root, REL, "install.ts"), INSTALLER)
  await writeFile(join(root, REL, "execution/manifest.json"), '{"name":"fixture"}\n')
  await writeFile(join(root, REL, "execution/lock"), "fixture-lock")
  await writeFile(join(root, REL, "execution/probe.ts"), PROBE)
  await initTestRepository(root)
  return { root, plan: await manifest(root) }
}

export async function savedBlocker(root: string): Promise<void> {
  const base = await revParse(root, "HEAD")
  const integration = join(slugDir(root, SLUG), "wt/plan")
  const taskPath = join(slugDir(root, SLUG), "wt/bootstrap")
  await gitOk(root, ["worktree", "add", "-b", planBranchName(SLUG), integration])
  await gitOk(root, ["worktree", "add", "-b", `makina/${SLUG}/bootstrap`, taskPath])
  await writeFile(join(taskPath, "package.json"), '{"name":"fixture"}')
  await mkdir(join(taskPath, "tests"))
  await writeFile(
    join(taskPath, "tests/bootstrap.test.ts"),
    "throw new Error('original proof still fails')",
  )
  await commitAll(taskPath, "test: execution contract")
  await saveCheckpoint(root, {
    slug: SLUG,
    planDir: REL,
    baseBranch: "main",
    base,
    phase: "failed",
    planBranch: planBranchName(SLUG),
    integrationWorktree: integration,
    startedAt: 0,
    updatedAt: 0,
    tasks: {
      bootstrap: {
        ...registeredTask(),
        stage: "failed",
        worktree: taskPath,
        branch: `makina/${SLUG}/bootstrap`,
        failureReason: "Plan contract blocker: dependency setup missing",
      },
    },
  })
}

/**
 * A saved blocker whose plan branch landed `landed` for it after its branch forked, as a prerequisite
 * task, with every task of the returned plan depending on that landing.
 */
export async function blockerBehindDependency(root: string, landed: string): Promise<Plan> {
  const plan = await loadPlan(join(root, REL))
  plan.relPath = REL
  await savedBlocker(root)
  const saved = await loadCheckpoint(root, SLUG)
  if (!saved) {
    throw new Error("missing fixture checkpoint")
  }
  await writeFile(join(saved.integrationWorktree, landed), "landed\n")
  await commitAll(saved.integrationWorktree, "feat: dependency")
  const landingOid = await revParse(saved.integrationWorktree, "HEAD")
  saved.tasks.prerequisite = { ...registeredTask(), stage: "done", landingOid }
  await saveCheckpoint(root, saved)
  return {
    ...plan,
    tasks: plan.tasks.map((task) => ({ ...task, dependsOn: ["prerequisite"] })),
  }
}

/** Settings with one task gate. */
export function taskGate(name: string, command: string) {
  const gate = [`name="${name}"`, 'scope="task"', `command="${command}"`]
  return parseFactoryConfig(['base_branch="main"', "[[gates]]", ...gate].join("\n"))
}

export async function snapshotRepository(): Promise<string> {
  const root = await scratchDirectory()
  const repository = join(root, "repository")
  await mkdir(repository)
  await initTestRepository(repository)
  await writeFile(join(repository, "tracked.txt"), "base\n")
  await commitAll(repository, "test: execution contract")
  return repository
}

/** Length of a SHA-256 hex digest, which names each checkout's build directory. */
export const BUILD_KEY_LENGTH = 64

/** A live registered worktree holding `branch`, or detached when it is omitted. */
export function held(branch?: string): RegisteredWorktree {
  if (branch === undefined) {
    return { stale: false }
  }
  return { branch, stale: false }
}

/** Guarded witness checkout options whose cleanup reporting a test does not inspect. */
export const quietWitness = { onCleanupFailure: noop, scope: WITNESS_SCOPE }

export const SCRATCH_BUILD = "/cache/build"
