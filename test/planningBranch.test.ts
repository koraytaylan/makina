/**
 * Planning branch records, numbering and approval landing against real Git
 * fixtures: repository-wide records across linked worktrees, unrecorded-branch
 * cleanup, strict record reading, hook-proof approval commits and exact
 * branch-name collision detection, hookless planning worktrees and canonical
 * planning-home checks. No model calls, no OpenCode server.
 */
import { afterEach, beforeEach, expect, test } from "bun:test"
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import process from "node:process"
import { compareCodeUnits } from "../src/compare.ts"
import { gitOk, revParse } from "../src/git.ts"
import {
  approvePlanningBranch,
  claimPlanningBranch,
  createPlanningBranch,
  listPlanningRecords,
  PLANNING_RECORD_EXTENSION,
  planningDirectory,
  readPlanningRecord,
  savePlanningRecord,
  selectPlanningRecord,
} from "../src/planningBranch.ts"
import type { PlanBrief, PlanningRecord } from "../src/planningTypes.ts"
import { removeFixtures } from "./execution.ts"

const TEST_TIMEOUT_MS = 60_000
const EXECUTABLE_HOOK_MODE = 0o755
const mathCore: PlanBrief = {
  slug: "math-core",
  objective: "Provide integer addition",
  dependsOn: [],
}
const originalStateHome = process.env.XDG_STATE_HOME
const cleanup: string[] = []

beforeEach(async () => {
  const stateHome = await realpath(await mkdtemp(join(tmpdir(), "planning-branch-state-")))
  cleanup.push(stateHome)
  process.env.XDG_STATE_HOME = stateHome
})

afterEach(async () => {
  if (originalStateHome === undefined) delete process.env.XDG_STATE_HOME
  else process.env.XDG_STATE_HOME = originalStateHome
  await removeFixtures(cleanup.splice(0))
})

/** A committed repository on `main` whose execution witness needs the seeded fixture. */
async function fixture(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "planning-branch-")))
  cleanup.push(root)
  await mkdir(join(root, ".makina"))
  await mkdir(join(root, "checks"))
  await writeFile(join(root, "README.md"), "# Fixture\n")
  await writeFile(
    join(root, "checks/math.ts"),
    'import { add } from "../src/math.ts"; if (add(2, 3) !== 5) throw new Error("addition is incorrect");\n',
  )
  await writeFile(join(root, ".makina", "factory.toml"), 'base_branch = "main"\n')
  await gitOk(root, ["init", "-q", "-b", "main"])
  await gitOk(root, ["config", "user.email", "test@example.invalid"])
  await gitOk(root, ["config", "user.name", "Test"])
  await gitOk(root, ["add", "README.md", ".makina/factory.toml", "checks/math.ts"])
  await gitOk(root, ["commit", "-qm", "chore: fixture"])
  return root
}

/** A linked worktree of `root` on its own branch, removed with the fixture. */
async function linkedWorktree(root: string): Promise<string> {
  const linked = `${root}-linked`
  cleanup.push(linked)
  await gitOk(root, ["worktree", "add", "-q", "-b", "feature", linked])
  return linked
}

const ARCHITECTURE =
  "# Architecture\n\n## Invariants\n\n| id | invariant | guards | enforced at |\n|---|---|---|---|\n| INV-1 | Addition is exact | `export function add(` | checks/math.ts |\n\n## Feasibility\n\n| task | constraints and sources | compatibility witness | preflight check |\n|---|---|---|---|\n| addition | Integer addition with no shared state | Existing TypeScript arithmetic supports a plus b | baseline |\n\n## State\n\nNone — pure functions.\n\n## Untrusted inputs\n\nNone — integer inputs only.\n"

const TASK_PACKET =
  "---\nid: addition\ntitle: Add integer addition\nworkstream: '0001'\nkind: task\ndepends_on: []\ngated: false\ntouches:\n  - src/math.ts\nstatus: todo\nmerged_as: ''\nchecks: [{name: addition, command: 'bun run checks/math.ts'}]\n---\n# Addition\n\n**Steps:**\n1. Create `src/math.ts` exporting `add(a, b)`.\n\n- **Done when:** `bun run checks/math.ts` exits 0 proving `add(2, 3) === 5`. [INV-1]\n"

/** Author one valid plan in the batch's worktree, commit it and record it as reviewed. */
async function reviewedBatch(record: PlanningRecord): Promise<PlanningRecord> {
  const [plan] = record.plans
  const relative = join("docs", "plans", plan.slug)
  const path = join(record.directory, relative)
  await mkdir(join(path, "tasks"), { recursive: true })
  await mkdir(join(path, "execution"), { recursive: true })
  await writeFile(
    join(path, "PLAN.md"),
    `---\nobjective: Add integer math\ndepends_on: []\nstatus: todo\npreflight_checks: [{name: baseline, command: "git diff --check"}]\nexecution_checks: [{name: execution, tasks: [addition], role: developer, operations: [edit], command: "bun run checks/math.ts", fixtures: [{source: "${relative}/execution/math.ts", target: "src/math.ts"}]}, {name: integration-execution, tasks: ["$integration"], role: architect, command: "git diff --check"}]\nchecks: [{name: group, command: "git diff --check"}]\n---\n# Math\n\nImplement addition only.\n`,
  )
  await writeFile(
    join(path, "execution/math.ts"),
    "export function add(a: number, b: number): number { return a + b }\n",
  )
  await writeFile(join(path, "ARCHITECTURE.md"), ARCHITECTURE)
  await writeFile(join(path, "STATUS.md"), "---\nstatus: todo\n---\n# Status\nNot started: 0/1\n")
  await writeFile(join(path, "tasks", "0101-addition.md"), TASK_PACKET)
  await gitOk(record.directory, ["add", "--", relative])
  await gitOk(record.directory, ["commit", "-qm", `docs(plans): author ${plan.slug}`])
  const reviewed = { ...record, readyOid: await revParse(record.directory, "HEAD") }
  await savePlanningRecord(reviewed)
  return reviewed
}

test(
  "approval commits without repository hooks and lands exactly the reviewed plan trees",
  async () => {
    const root = await fixture()
    const record = await reviewedBatch(
      await createPlanningBranch(root, "math-tools", "main", [mathCore]),
    )
    // A pre-commit hook that rewrites and re-stages plan files, recording each run.
    const marker = join(root, "..", `hook-ran-${crypto.randomUUID()}`)
    cleanup.push(marker)
    const hooks = join(root, ".git", "hooks")
    await mkdir(hooks, { recursive: true })
    const hook = join(hooks, "pre-commit")
    await writeFile(
      hook,
      `#!/bin/sh\ntouch '${marker}'\nfor file in docs/plans/*/STATUS.md; do [ -f "$file" ] && printf 'hook edit\\n' >> "$file" && git add "$file"; done\nexit 0\n`,
    )
    await chmod(hook, EXECUTABLE_HOOK_MODE)
    await gitOk(root, ["config", "core.hooksPath", hooks])

    const report = await approvePlanningBranch(root, record.branch)
    expect(report).toContain("squash-merged 1 plan(s) into main")
    expect(await Bun.file(marker).exists()).toBe(false)
    const path = `docs/plans/${record.plans[0].slug}`
    expect(await revParse(root, `HEAD:${path}`)).toBe(
      await revParse(root, `${record.readyOid}:${path}`),
    )
    // The same hook does run on an ordinary commit, so the approval really bypassed it.
    await gitOk(root, ["commit", "-q", "--allow-empty", "-m", "chore: hooked"])
    expect(await Bun.file(marker).exists()).toBe(true)
  },
  TEST_TIMEOUT_MS,
)

test(
  "approval accepts a planning home reached through a symlinked state home",
  async () => {
    const real = await realpath(await mkdtemp(join(tmpdir(), "planning-branch-real-state-")))
    const link = `${real}-link`
    cleanup.push(real, link)
    await symlink(real, link)
    process.env.XDG_STATE_HOME = link
    const root = await fixture()
    const record = await reviewedBatch(
      await createPlanningBranch(root, "math-tools", "main", [mathCore]),
    )
    expect(record.directory.startsWith(link)).toBe(true)
    expect(await approvePlanningBranch(root, record.branch)).toContain(
      "squash-merged 1 plan(s) into main",
    )
  },
  TEST_TIMEOUT_MS,
)

test(
  "approval refuses a planning checkout whose key directory below the planning home is a symlink",
  async () => {
    const root = await fixture()
    const record = await reviewedBatch(
      await createPlanningBranch(root, "math-tools", "main", [mathCore]),
    )
    const key = dirname(record.directory)
    const moved = join(dirname(dirname(key)), "moved-key")
    await rename(key, moved)
    await symlink(moved, key)
    await expect(approvePlanningBranch(root, record.branch)).rejects.toThrow(
      "is not a canonical path inside the planning home",
    )
    expect(await revParse(root, "HEAD")).toBe(record.baseOid)
  },
  TEST_TIMEOUT_MS,
)

test(
  "approval with a removed planning worktree refuses with a restore instruction that works",
  async () => {
    const root = await fixture()
    const record = await reviewedBatch(
      await createPlanningBranch(root, "math-tools", "main", [mathCore]),
    )
    await rm(record.directory, { recursive: true, force: true })
    await expect(approvePlanningBranch(root, record.branch)).rejects.toThrow(
      `planning checkout ${record.directory} for ${record.branch} is missing; restore it (git worktree prune, then git worktree add ${record.directory} ${record.branch}) before approval`,
    )
    expect(await revParse(root, "HEAD")).toBe(record.baseOid)
    // The named restore steps succeed despite the stale registration and allow approval.
    await gitOk(root, ["worktree", "prune"])
    await gitOk(root, ["worktree", "add", "-q", record.directory, record.branch])
    expect(await approvePlanningBranch(root, record.branch)).toContain(
      "squash-merged 1 plan(s) into main",
    )
  },
  TEST_TIMEOUT_MS,
)

test("a failed record write removes the unrecorded branch and worktree so a retry reuses the name", async () => {
  const root = await fixture()
  const base = planningDirectory(root)
  // Once the worktree is checked out, a directory appears where its record file belongs, so
  // the record's atomic rename fails after the branch and worktree were created. Worktree
  // registration runs without hooks, so a smudge filter (which runs at the checkout's top
  // level) injects the failure instead.
  await writeFile(join(root, ".gitattributes"), "README.md filter=block-record\n")
  await gitOk(root, ["add", ".gitattributes"])
  await gitOk(root, ["commit", "-qm", "chore: filter"])
  await gitOk(root, [
    "config",
    "filter.block-record.smudge",
    `mkdir "$(pwd)${PLANNING_RECORD_EXTENSION}"; cat`,
  ])
  await expect(createPlanningBranch(root, "math-tools", "main", [mathCore])).rejects.toThrow()
  await gitOk(root, ["config", "--unset", "filter.block-record.smudge"])
  expect(await gitOk(root, ["branch", "--list", "plans/*"])).toBe("")
  expect(await gitOk(root, ["worktree", "list", "--porcelain"])).not.toContain(
    join(base, "math-tools"),
  )
  // Neither the worktree nor a temporary record file is left beside the blocking directory.
  expect(await readdir(base)).toEqual([`math-tools${PLANNING_RECORD_EXTENSION}`])

  await rm(join(base, `math-tools${PLANNING_RECORD_EXTENSION}`), { recursive: true })
  const retried = await createPlanningBranch(root, "math-tools", "main", [mathCore])
  expect(retried.branch).toBe("plans/math-tools")
  expect((await listPlanningRecords(root)).map((record) => record.branch)).toEqual([
    "plans/math-tools",
  ])
})

test("an existing branch is detected even when a tag shares its name", async () => {
  const root = await fixture()
  const first = await createPlanningBranch(root, "math-tools", "main", [mathCore])
  await gitOk(root, ["tag", first.branch])
  const second = await createPlanningBranch(root, "math-tools", "main", [
    { ...mathCore, slug: "math-ui" },
  ])
  expect(second.branch).toBe("plans/math-tools-2")
  expect(second.plans.map((plan) => plan.slug)).toEqual(["0002-math-ui"])
})

test("a name claimed by another process after the snapshot is skipped, never overwritten", async () => {
  const root = await fixture()
  const baseOid = await revParse(root, "refs/heads/main")
  // Another process claims plans/math-tools after this attempt listed no plans/ branches.
  await gitOk(root, ["update-ref", "refs/heads/plans/math-tools", baseOid])
  expect(await claimPlanningBranch(root, "math-tools", baseOid, new Set())).toBe(
    "plans/math-tools-2",
  )
  expect(await revParse(root, "refs/heads/plans/math-tools")).toBe(baseOid)
  expect(await revParse(root, "refs/heads/plans/math-tools-2")).toBe(baseOid)
})

test("a claim failure other than a taken name propagates without advancing", async () => {
  const root = await fixture()
  const baseOid = await revParse(root, "refs/heads/main")
  // A nested ref makes the bare name impossible to create although it does not exist.
  await gitOk(root, ["update-ref", "refs/heads/plans/math-tools/nested", baseOid])
  await expect(claimPlanningBranch(root, "math-tools", baseOid, new Set())).rejects.toThrow(
    "cannot create planning branch plans/math-tools",
  )
  expect(await gitOk(root, ["branch", "--list", "plans/math-tools-*"])).toBe("")
})

test("a failed attach removes only the branch this attempt claimed", async () => {
  const root = await fixture()
  const baseOid = await revParse(root, "refs/heads/main")
  await gitOk(root, ["update-ref", "refs/heads/plans/math-tools", baseOid])
  // A non-empty directory where the claimed branch's worktree belongs fails the attach.
  const blocked = join(planningDirectory(root), "math-tools-2")
  await mkdir(blocked, { recursive: true })
  await writeFile(join(blocked, "occupied"), "foreign\n")
  await expect(createPlanningBranch(root, "math-tools", "main", [mathCore])).rejects.toThrow()
  expect(await revParse(root, "refs/heads/plans/math-tools")).toBe(baseOid)
  expect((await gitOk(root, ["branch", "--list", "plans/*"])).trim()).toBe("plans/math-tools")
})

test("a non-directory plan records root is refused naming its exact component", async () => {
  const root = await fixture()
  await writeFile(join(root, "docs"), "not a directory\n")
  await gitOk(root, ["add", "docs"])
  await gitOk(root, ["commit", "-qm", "chore: docs file"])
  await expect(createPlanningBranch(root, "math-tools", "main", [mathCore])).rejects.toThrow(
    "unsafe planning directory: docs",
  )
  await gitOk(root, ["rm", "-q", "docs"])
  await mkdir(join(root, "docs"))
  await writeFile(join(root, "docs", "plans"), "not a directory\n")
  await gitOk(root, ["add", "docs/plans"])
  await gitOk(root, ["commit", "-qm", "chore: plans file"])
  await expect(createPlanningBranch(root, "math-tools", "main", [mathCore])).rejects.toThrow(
    "unsafe planning directory: docs/plans",
  )
  expect(await gitOk(root, ["branch", "--list", "plans/*"])).toBe("")
})

test("corrupt or malformed planning records fail closed naming the file", async () => {
  const root = await fixture()
  const record = await createPlanningBranch(root, "math-tools", "main", [mathCore])
  const base = planningDirectory(root)
  const file = join(base, `math-tools${PLANNING_RECORD_EXTENSION}`)
  await writeFile(file, "{")
  await expect(listPlanningRecords(root)).rejects.toThrow(
    `invalid planning record math-tools${PLANNING_RECORD_EXTENSION}: `,
  )
  await writeFile(file, JSON.stringify({ ...record, plans: null }))
  await expect(listPlanningRecords(root)).rejects.toThrow("plans is not an array")
  await writeFile(file, JSON.stringify({ ...record, plans: [{ ...record.plans[0], slug: "x" }] }))
  await expect(listPlanningRecords(root)).rejects.toThrow("is not a numbered plan slug")
  await writeFile(
    file,
    JSON.stringify({ ...record, plans: [{ ...record.plans[0], slug: "../x" }] }),
  )
  await expect(listPlanningRecords(root)).rejects.toThrow("is not a numbered plan slug")
  await writeFile(file, "null")
  await expect(listPlanningRecords(root)).rejects.toThrow("record is not an object")
  await writeFile(file, JSON.stringify({ ...record, readyOid: 1 }))
  await expect(
    readPlanningRecord(root, base, `math-tools${PLANNING_RECORD_EXTENSION}`),
  ).rejects.toThrow("readyOid is not a string")
  await writeFile(file, JSON.stringify({ ...record, repository: "/elsewhere" }))
  await expect(listPlanningRecords(root)).rejects.toThrow("does not match its location")
  await writeFile(file, JSON.stringify(record))
  expect(await listPlanningRecords(root)).toEqual([record])
})

test(
  "batches from linked worktrees reserve numbers, stay visible and approve from the main checkout",
  async () => {
    const root = await fixture()
    const linked = await linkedWorktree(root)
    const fromLinked = await createPlanningBranch(linked, "linked-math", "main", [mathCore])
    expect(fromLinked.root).toBe(linked)
    expect(fromLinked.repository).toBe(root)
    expect(fromLinked.directory.startsWith(planningDirectory(root))).toBe(true)
    const fromMain = await createPlanningBranch(root, "main-math", "main", [
      { ...mathCore, slug: "math-ui" },
    ])
    expect(fromMain.plans.map((plan) => plan.slug)).toEqual(["0002-math-ui"])
    const listings = await Promise.all([root, linked].map(listPlanningRecords))
    for (const listing of listings)
      expect(listing.map((record) => record.branch).toSorted(compareCodeUnits)).toEqual([
        "plans/linked-math",
        "plans/main-math",
      ])

    const reviewed = await reviewedBatch(fromLinked)
    expect(selectPlanningRecord(await listPlanningRecords(root), "0001").branch).toBe(
      reviewed.branch,
    )
    // The authoring checkout is gone; the main checkout holding the base still approves.
    await gitOk(root, ["worktree", "remove", "--force", linked])
    const report = await approvePlanningBranch(root, "0001")
    expect(report).toContain(`Approved ${reviewed.branch}`)
    expect(await revParse(root, "HEAD:docs/plans/0001-math-core")).toBe(
      await revParse(root, `${reviewed.readyOid}:docs/plans/0001-math-core`),
    )
  },
  TEST_TIMEOUT_MS,
)

test("records saved per linked checkout before repository keying stay visible to numbering", async () => {
  const root = await fixture()
  const linked = await linkedWorktree(root)
  // A legacy record: keyed by the linked checkout and naming only its root.
  const legacyBase = planningDirectory(linked)
  const directory = join(legacyBase, "legacy-math")
  await mkdir(legacyBase, { recursive: true })
  const baseOid = await revParse(root, "refs/heads/main")
  await gitOk(root, ["worktree", "add", "-q", "-b", "plans/legacy-math", directory, baseOid])
  const legacy: PlanningRecord = {
    branch: "plans/legacy-math",
    root: linked,
    directory,
    baseBranch: "main",
    baseOid,
    plans: [{ ...mathCore, slug: "0001-math-core" }],
  }
  await savePlanningRecord(legacy)
  expect(await listPlanningRecords(root)).toEqual([legacy])
  // Its authoring checkout is gone; its planning worktree still locates the record.
  await gitOk(root, ["worktree", "remove", "--force", linked])
  expect(await listPlanningRecords(root)).toEqual([legacy])
  const next = await createPlanningBranch(root, "main-math", "main", [
    { ...mathCore, slug: "math-ui" },
  ])
  expect(next.plans.map((plan) => plan.slug)).toEqual(["0002-math-ui"])
})
