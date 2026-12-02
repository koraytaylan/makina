/** Shared saved-run fixtures of the recovery suites: a seeded plan, its failed run and a completed run. */
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint, registeredTask, saveCheckpoint, slugDir } from "../src/checkpoint.ts"
import type { Checkpoint } from "../src/checkpointTypes.ts"
import { parseFactoryConfig } from "../src/config.ts"
import { MERGED_AS_KEY, SESSION_ID_FIELD } from "../src/externalKeys.ts"
import { gitOk } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { commitAll } from "../src/gitTree.ts"
import { loadPlan } from "../src/plan.ts"
import { withFrontmatter } from "../src/planFrontmatter.ts"
import { recoverFactoryRun } from "../src/recover.ts"
import { initTestRepository, scratchInto } from "./execution.ts"
import { required } from "./required.ts"

/**
 * Recovery scenarios run real Git worktrees, merges and checkpoints, which take
 * under a second alone but far longer under a loaded host; bun's 5 s default
 * fails them on wall-clock time, not on behavior. Each test stays bounded by this cap.
 */
const RECOVERY_TEST_TIMEOUT_MS = 60_000

const SLUG = "0004-recovery"
const REL = `docs/plans/${SLUG}`
/** Sessions one repair round spawns: its architect and its independent reviewer. */
const ONE_REPAIR_REVIEW_ROUND = 2
/** The fixture's factory settings: its base branch is `develop`. */
const DEVELOP_FACTORY_CONFIG = `base_branch = "develop"\n`
/** Larger than any pipe buffer, so Git exits before consuming it. */
const LARGE_INPUT_BYTES = 8_388_608
const SHA1_HEX_LENGTH = 40
/** A recovery merge conflict is refused by name, listing the conflicted path. */
const CONFLICT_REFUSAL = /refused: .*conflicts.*implementation\.ts/u
/** Fixture roots each recovery test file removes in its own `afterEach`. */
const recoveryDirectories: string[] = []
const scratch = scratchInto(recoveryDirectories, "makina-recovery-")
interface RepairTool {
  name: string
  execute: (
    input: unknown,
    execution: { [SESSION_ID_FIELD]: string },
  ) => Promise<{ content: string }>
}
const packet = (id: string) => `---
id: ${id}
title: Add ${id}
workstream: "0001"
kind: task
depends_on: []
gated: false
touches: [src/${id}.ts]
status: todo
merged_as: ""
---
# Add ${id}

**Steps:**
1. Create src/${id}.ts exporting ${id}.

- **Done when:** src/${id}.ts exports ${id}. [INV-1]
`

async function seed() {
  const root = await scratch()
  await mkdir(join(root, REL, "tasks"), { recursive: true })
  await writeFile(join(root, ".gitignore"), "/.makina/factory/\n")
  await writeFile(join(root, REL, "SCOPE.md"), "# Approved scope\n")
  await writeFile(join(root, REL, "STATUS.md"), "# Status\n")
  await writeFile(
    join(root, REL, "ARCHITECTURE.md"),
    "# Architecture\n\n## Invariants\n\n| id | invariant | guards | enforced at |\n|---|---|---|---|\n| INV-1 | Exports exist | exports | src/a.ts |\n\n## State\n\nNone — nothing.\n\n## Untrusted inputs\n\nNone — nothing.\n",
  )
  await writeFile(join(root, REL, "tasks/0101-a.md"), packet("a"))
  await writeFile(join(root, REL, "tasks/0102-b.md"), packet("b"))
  await initTestRepository(root, "develop")
  const base = await commitAll(root, "chore: fixture")
  return { root, base }
}

async function fixture() {
  const { root, base } = await seed()
  const path = join(slugDir(root, SLUG), "wt", "plan")
  const taskPath = join(slugDir(root, SLUG), "wt", "b")
  const branch = `plan/${SLUG}`
  const taskBranch = `makina/${SLUG}/b`
  await gitOk(root, ["worktree", "add", "-b", branch, path])
  await gitOk(root, ["worktree", "add", "-b", taskBranch, taskPath])
  await writeFile(join(path, REL, "STATUS.md"), "# Old run notes\n")
  const oldHead = await commitAll(path, "chore: fixture")
  await writeFile(join(root, REL, "PLAN.md"), "# Published execution manifest\n")
  await writeFile(
    join(root, REL, "tasks/0101-a.md"),
    packet("a")
      .replace("status: todo", "status: done")
      .replace('merged_as: ""', `merged_as: "${base}"`),
  )
  const published = await commitAll(root, "chore: fixture")
  const checkpoint: Checkpoint = {
    slug: SLUG,
    planDir: REL,
    baseBranch: "develop",
    base,
    phase: "failed",
    planBranch: branch,
    integrationWorktree: path,
    startedAt: Date.now(),
    updatedAt: Date.now(),
    tasks: {
      a: { ...registeredTask(), stage: "done", landingOid: base },
      b: {
        ...registeredTask(),
        stage: "failed",
        worktree: taskPath,
        branch: taskBranch,
      },
    },
  }
  await saveCheckpoint(root, checkpoint)
  return { root, path, taskPath, checkpoint, published, oldHead }
}

async function completedFixture() {
  const h = await fixture()
  await recoverFactoryRun(h.root, "4")
  const checkpoint = required(
    await loadCheckpoint(h.root, SLUG),
    "await loadCheckpoint h root SLUG",
  )
  const landing = await revParse(h.path, "HEAD")
  checkpoint.tasks.b.stage = "done"
  checkpoint.tasks.b.landingOid = landing
  const path = join(h.path, REL, "tasks/0102-b.md")
  await writeFile(
    path,
    withFrontmatter(await readFile(path, "utf8"), { status: "done", [MERGED_AS_KEY]: landing }),
  )
  await commitAll(h.path, "chore: fixture")
  await saveCheckpoint(h.root, checkpoint)
  const plan = await loadPlan(join(h.root, REL))
  plan.relPath = REL
  return { ...h, checkpoint, plan, config: parseFactoryConfig("") }
}

async function repairFeasibilityManifest(root: string): Promise<void> {
  await writeFile(
    join(root, REL, "PLAN.md"),
    `---\ntoolchains: [bun, git]\nobjective: Restore exports\nchecks: [{name: integration, command: "git diff --check"}]\npreflight_checks: [{name: baseline, command: "git diff --check"}]\nexecution_checks: ${JSON.stringify(
      [
        ...["a", "b"].map((id) => ({
          name: `${id}-route`,
          tasks: [id],
          role: "developer",
          operations: ["edit"],
          command: `test -f src/${id}.ts`,
          fixtures: [{ source: `${REL}/execution/${id}.ts`, target: `src/${id}.ts` }],
        })),
        {
          name: "integration-execution",
          tasks: ["$integration"],
          role: "architect",
          command: "git diff --check",
        },
      ],
    )}\n---\n# Published execution manifest\n`,
  )
  await mkdir(join(root, REL, "execution"))
  await Promise.all(
    ["a", "b"].map((id) =>
      writeFile(join(root, REL, `execution/${id}.ts`), `export const ${id} = true\n`),
    ),
  )
  const path = join(root, REL, "ARCHITECTURE.md")
  await writeFile(
    path,
    `${await readFile(path, "utf8")}\n## Feasibility\n\n| task | constraints and sources | compatibility witness | preflight check |\n|---|---|---|---|\n| a | TypeScript named exports | Existing module syntax supports the export | baseline |\n| b | TypeScript named exports | Same independent export with no shared state | baseline |\n`,
  )
  await Promise.all(
    ["a", "b"].map(async (id, index) => {
      const file = join(root, REL, "tasks", `010${index + 1}-${id}.md`)
      await writeFile(
        file,
        withFrontmatter(await readFile(file, "utf8"), {
          checks: JSON.stringify([{ name: "exports", command: `test -f src/${id}.ts` }]),
        }),
      )
    }),
  )
  await commitAll(root, "chore: fixture")
}

export type { RepairTool }
export {
  CONFLICT_REFUSAL,
  completedFixture,
  DEVELOP_FACTORY_CONFIG,
  fixture,
  LARGE_INPUT_BYTES,
  ONE_REPAIR_REVIEW_ROUND,
  packet,
  RECOVERY_TEST_TIMEOUT_MS,
  REL,
  recoveryDirectories,
  repairFeasibilityManifest,
  SHA1_HEX_LENGTH,
  SLUG,
  seed,
}
