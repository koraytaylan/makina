import { access, mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { planBranchName, saveCheckpoint, slugDir } from "@makina/core/checkpoint.ts"
import { gitOk } from "@makina/core/git.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { loadPlan } from "@makina/core/plan.ts"
import { initTestRepository, scratchInto } from "@makina/core/test/execution.ts"

export const feasibilityDirectories: string[] = []
export const scratchDirectory = scratchInto(feasibilityDirectories, "makina-feasibility-")

export const SLUG = "0004-target"

export const REFUSAL_PREFIX = /^refused: /u

/** A file under the plan records, which an uncommitted change makes an admission refuse. */
export const RECORD_NOTE = `docs/plans/${SLUG}/notes.txt`

/** What an admission says of a plan record with an uncommitted change. */
export const RECORDS_REFUSAL = "plan records under docs/plans have uncommitted changes"

export const EXECUTION_LINE = /^execution_checks:.*\n/mu

/** Generous bound for a test whose preflight witness would otherwise sleep far longer. */
export const STOPPED_PREFLIGHT_TIMEOUT_MS = 30_000

export const WITNESS_POLL_MS = 20

export const signal = () => new AbortController().signal

export const models = {
  architect: "test/architect",
  reviewer: "test/architect",
}

export async function fixture(command = "git diff --check") {
  const root = await scratchDirectory()
  const path = join(root, "docs/plans", SLUG)
  await mkdir(join(path, "tasks"), { recursive: true })
  await mkdir(join(root, ".makina"))
  await writeFile(join(root, ".gitignore"), ".makina/\n")
  await writeFile(join(root, ".makina/factory.toml"), 'base_branch="main"\n')
  await writeFile(
    join(path, "PLAN.md"),
    `---\ntoolchains: [bun, git]\nobjective: Prove task\nstatus: todo\npreflight_checks: [{name: budget, command: ${JSON.stringify(command)}}]\nexecution_checks: [{name: execution, tasks: [proof], role: developer, operations: [edit], command: "test -f src/proof.ts", fixtures: [{source: "docs/plans/${SLUG}/execution/proof.ts", target: "src/proof.ts"}]}, {name: integration-execution, tasks: ["$integration"], role: architect, command: "git diff --check"}]\nchecks: [{name: group, command: "git diff --check"}]\n---\n# Scope\n`,
  )
  await mkdir(join(path, "execution"))
  await writeFile(join(path, "execution/proof.ts"), "export const proof = true\n")
  await writeFile(join(path, "STATUS.md"), "---\nstatus: todo\n---\nPending\n")
  await writeFile(
    join(path, "ARCHITECTURE.md"),
    "# Architecture\n\n## Invariants\n\nNone — no shared invariants.\n\n## Feasibility\n\n| task | constraints and sources | compatibility witness | preflight check |\n|---|---|---|---|\n| proof | Preserved sidebar 28 and padding 3 | Detail width is terminal minus sidebar minus padding | budget |\n\n## State\n\nNone — no state.\n\n## Untrusted inputs\n\nNone — no input.\n",
  )
  await writeFile(
    join(path, "tasks/0101-proof.md"),
    "---\nid: proof\ntitle: Prove task\nworkstream: '0100'\nkind: task\ndepends_on: []\ngated: false\ntouches: [src/proof.ts]\nstatus: todo\nmerged_as: ''\nchecks: [{name: focused, command: 'test -f src/proof.ts'}]\n---\n# Proof\n\n**Steps:**\n1. Implement the task and its focused proof.\n\n- **Done when:** `test -f src/proof.ts` succeeds.\n",
  )
  await initTestRepository(root)
  await commitAll(root, "test: feasibility fixture")
  return { root, plan: await loadPlan(path) }
}

export async function savedRun(root: string) {
  const base = await gitOk(root, ["rev-parse", "HEAD"])
  const integrationWorktree = join(slugDir(root, SLUG), "wt/plan")
  const planBranch = planBranchName(SLUG)
  await gitOk(root, ["worktree", "add", "-b", planBranch, integrationWorktree, "HEAD"])
  await saveCheckpoint(root, {
    slug: SLUG,
    planDir: `docs/plans/${SLUG}`,
    baseBranch: "main",
    base: base.trim(),
    phase: "failed",
    planBranch,
    integrationWorktree,
    startedAt: 0,
    updatedAt: 0,
    tasks: {},
  })
}

export async function replaceRecord(root: string, file: string, before: string, after: string) {
  const path = join(root, "docs/plans", SLUG, file)
  await writeFile(path, (await readFile(path, "utf8")).replace(before, after))
  await gitOk(root, ["add", "--", path])
  await gitOk(root, ["commit", "-qm", "test: change admission contract"])
}

export async function refusedFixture(kind: string) {
  let choice: "test 24 -ge 31" | undefined
  if (kind === "failed baseline") {
    choice = "test 24 -ge 31"
  } else {
    choice = undefined
  }
  const { root } = await fixture(choice)
  if (kind === "undeclared witness") {
    await replaceRecord(root, "ARCHITECTURE.md", "| budget |", "| R+U+T |")
  }
  if (kind === "missing execution route") {
    const path = join(root, "docs/plans", SLUG, "PLAN.md")
    await writeFile(path, (await readFile(path, "utf8")).replace(EXECUTION_LINE, ""))
    await gitOk(root, ["add", "--", path])
    await gitOk(root, ["commit", "-qm", "test: absent execution contract"])
  }
  if (kind === "missing proof") {
    await replaceRecord(
      root,
      "tasks/0101-proof.md",
      "checks: [{name: focused, command: 'test -f src/proof.ts'}]\n",
      "",
    )
  }
  if (kind === "conflicting proof") {
    await writeFile(
      join(root, ".makina/factory.toml"),
      ['base_branch="main"', "[[gates]]", 'name="group"', 'command="git status --short"', ""].join(
        "\n",
      ),
    )
  }
  if (kind === "dirty checkout") {
    await writeFile(join(root, RECORD_NOTE), "preserve me\n")
  }
  if (kind === "wrong branch") {
    await gitOk(root, ["switch", "-c", "other"])
  }
  if (kind === "unfinished dependency") {
    await replaceRecord(
      root,
      "PLAN.md",
      "status: todo",
      "status: todo\ndepends_on: [0003-prerequisite]",
    )
  }
  return root
}

/** Resolve once a file exists, polling so the caller can act while the writer keeps running. */
export async function fileAppears(path: string): Promise<void> {
  const present = await access(path).then(
    () => true,
    () => false,
  )
  if (present) {
    return
  }
  await Bun.sleep(WITNESS_POLL_MS)
  return fileAppears(path)
}

/** The frontmatter line a previous dependency rewrite left in the fixture plan. */
export const DEPENDS_ON_LINE = /^depends_on:.*\n/mu

/** Rewrites the fixture plan to depend on one plan, then records that plan's own and roll-up status. */
export async function withDependency(
  root: string,
  dependency: string,
  rollupCell: string,
  own: string,
) {
  const planPath = join(root, "docs/plans", SLUG, "PLAN.md")
  const planText = (await readFile(planPath, "utf8")).replace(DEPENDS_ON_LINE, "")
  await writeFile(
    planPath,
    planText.replace("status: todo\n", `status: todo\ndepends_on: [${dependency}]\n`),
  )
  const depDir = join(root, "docs/plans", dependency)
  await mkdir(depDir, { recursive: true })
  await writeFile(join(depDir, "STATUS.md"), `---\nstatus: ${own}\n---\nPending\n`)
  await writeFile(
    join(root, "docs/plans/STATUS.md"),
    `# Plans — roll-up board\n\n| Plan | Title | Status | Tasks | Outcome | Status doc |\n|---|---|---|---|---|---|\n| ${dependency.split("-")[0]} | Dep | ${rollupCell} | 0/1 | pending | [status](${dependency}/STATUS.md) |\n`,
  )
  await commitAll(root, "test: repair dependency fixture")
}
