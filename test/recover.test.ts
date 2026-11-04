import { expect, setDefaultTimeout, test } from "bun:test"
import {
  appendFile,
  chmod,
  cp,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint, registeredTask, saveCheckpoint, slugDir } from "../src/checkpoint.ts"
import { acquireLock } from "../src/checkpointLock.ts"
import { PERMISSION_MODULUS, parseFactoryConfig } from "../src/config.ts"
import { MERGED_AS_KEY, SESSION_ID_FIELD } from "../src/externalKeys.ts"
import { PRIVATE_FILE_MODE } from "../src/fsPath.ts"
import { gitOk, gitOkWithInput } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { commitAll } from "../src/gitTree.ts"
import { noop } from "../src/noop.ts"
import { setupMakina } from "../src/opencode/plugin.ts"
import { loadPlan } from "../src/plan.ts"
import { withFrontmatter } from "../src/planFrontmatter.ts"
import {
  preserveIntegrationEdits,
  recoverFactoryRun,
  recoverRepairedRun,
  verifiedExecutionBaseline,
  verifyFactoryRunAdmission,
  verifyFactoryRunRecovery,
} from "../src/recover.ts"
import { repairRunPlanRecord } from "../src/repair.ts"
import { RepairDriver, repairRequiredTargets } from "../src/repairDriver.ts"
import type { Checkpoint } from "../src/types.ts"
import { completeReport } from "./developerReport.ts"
import { EXECUTABLE_MODE, initTestRepository, scratchDirectories } from "./execution.ts"
import { pluginRegistry, withPluginHooks } from "./pluginHooks.ts"
import { repairSessionHarness } from "./repairHarness.ts"
import { required } from "./required.ts"

/**
 * Recovery scenarios run real Git worktrees, merges and checkpoints, which take
 * under a second alone but far longer under a loaded host; bun's 5 s default
 * fails them on wall-clock time, not on behavior. Each test stays bounded by this cap.
 */
const RECOVERY_TEST_TIMEOUT_MS = 60_000
setDefaultTimeout(RECOVERY_TEST_TIMEOUT_MS)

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
const scratch = scratchDirectories("makina-recovery-")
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

test("recovery accepts a symlinked published plan entry and refuses a plan outside docs/plans", async () => {
  const { root } = await seed()
  await writeFile(join(root, REL, "PLAN.md"), "# Published execution manifest\n")
  const archived = `archive/${SLUG}`
  await mkdir(join(root, "archive"))
  await cp(join(root, REL), join(root, archived), { recursive: true })
  await expect(recoverFactoryRun(root, archived)).rejects.toThrow(
    "refused: recovery requires the published plan under docs/plans",
  )
  // An in-checkout directory that is not a plan is refused for publication before it is parsed.
  await mkdir(join(root, "src"))
  await writeFile(join(root, "src", "index.ts"), "export {}\n")
  await expect(recoverFactoryRun(root, "src")).rejects.toThrow(
    "refused: recovery requires the published plan under docs/plans",
  )
  const records = `records/${SLUG}`
  await mkdir(join(root, "records"))
  await rename(join(root, REL), join(root, records))
  await symlink(join("..", "..", records), join(root, REL), "dir")
  expect(await recoverFactoryRun(root, REL)).toBe(`No saved run to recover for ${SLUG}.`)
})

test("recovers a legacy saved run, preserves history and progress, and survives normal factory record repair", async () => {
  const h = await fixture()
  expect(await recoverFactoryRun(h.root, "4")).toContain("implementation was not started")
  const saved = required(await loadCheckpoint(h.root, SLUG), "await loadCheckpoint h root SLUG")
  expect(saved.base).toBe(h.published)
  expect(saved.tasks).toEqual(h.checkpoint.tasks)
  expect(saved.phase).toBe("failed")
  expect(await revParse(h.root, "HEAD")).toBe(h.published)
  await gitOk(h.path, ["merge-base", "--is-ancestor", h.oldHead, "HEAD"])
  await gitOk(h.path, ["merge-base", "--is-ancestor", h.published, "HEAD"])
  expect(await revParse(h.path, "HEAD^{tree}")).toBe(await revParse(h.root, "HEAD^{tree}"))
  expect(await revParse(h.taskPath, "HEAD^{tree}")).toBe(await revParse(h.root, "HEAD^{tree}"))
  const plan = await loadPlan(join(h.path, REL))
  plan.relPath = REL
  expect(plan.tasks.find((task) => task.id === "b")?.status).toBe("todo")
  expect(await repairRunPlanRecord(h.path, plan, saved)).toEqual({ changes: [] })
  const backup = required(
    (await readdir(slugDir(h.root, SLUG))).find((name) => name.startsWith("recovery-")),
    "await readdir slugDir h root SLUG find name name startsWith recovery",
  )
  expect(
    JSON.parse(await readFile(join(slugDir(h.root, SLUG), backup), "utf8")).checkpoint,
  ).toEqual(h.checkpoint)
  expect((await stat(join(slugDir(h.root, SLUG), backup))).mode % PERMISSION_MODULUS).toBe(
    PRIVATE_FILE_MODE,
  )
  expect(await recoverFactoryRun(h.root, "4")).toContain("already current")
})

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

test("read-only admission pins interrupted integration edits and host recovery preserves them without accepting or publishing", async () => {
  const h = await completedFixture()
  const head = await revParse(h.path, "HEAD")
  await writeFile(join(h.path, "staging.ts"), "staged-only preserved bytes\n")
  await gitOk(h.path, ["add", "staging.ts"])
  await writeFile(join(h.path, "staging.ts"), "final working bytes\n")
  await writeFile(join(h.path, "preserved.bin"), Buffer.from([0, 1]))
  const state = await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")
  const baseline = await verifiedExecutionBaseline(h.root, h.plan, h.config, noop)
  await baseline.unchanged()
  expect(await revParse(h.path, "HEAD")).toBe(head)
  await writeFile(join(h.path, "preserved.bin"), Buffer.from([1, 0]))
  await expect(baseline.unchanged()).rejects.toThrow("edits changed")
  const release = await acquireLock(h.root, SLUG)
  try {
    const preserved = await preserveIntegrationEdits(h.root, h.plan, h.config)
    expect(preserved).toBe(await revParse(h.path, "HEAD"))
    expect(await gitOk(h.path, ["status", "--porcelain"])).toBe("")
    expect(await readFile(join(h.path, "preserved.bin"))).toEqual(Buffer.from([1, 0]))
    expect(await readFile(join(h.path, "staging.ts"), "utf8")).toBe("final working bytes\n")
    expect(await gitOk(h.path, ["show", "HEAD^:staging.ts"])).toBe("staged-only preserved bytes\n")
    expect(await gitOk(h.path, ["log", "-1", "--format=%s"])).toContain("unaccepted interrupted")
    expect(await preserveIntegrationEdits(h.root, h.plan, h.config)).toBeUndefined()
  } finally {
    await release()
  }
  expect(await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")).toBe(state)
  expect(await revParse(h.root, "HEAD")).toBe(h.published)
  expect((await loadPlan(join(h.root, REL))).tasks.find((task) => task.id === "b")?.status).toBe(
    "todo",
  )
})

test("read-only admission judges the admitted integration commit's records, not a dirty plan-record overlay", async () => {
  const h = await completedFixture()
  const head = await revParse(h.path, "HEAD")
  const record = join(h.path, REL, "tasks/0102-b.md")
  await writeFile(
    record,
    withFrontmatter(await readFile(record, "utf8"), { status: "todo", [MERGED_AS_KEY]: '""' }),
  )
  const baseline = await verifiedExecutionBaseline(h.root, h.plan, h.config, noop)
  expect(baseline.ref).toBe(head)
  const task = baseline.plan.tasks.find((candidate) => candidate.id === "b")
  expect(task?.status).toBe("done")
  expect(task?.mergedAs).toBe(h.checkpoint.tasks.b.landingOid)
  await baseline.unchanged()
  expect(await revParse(h.path, "HEAD")).toBe(head)
})

test("interrupted integration plan-record edits are discarded while implementation edits are preserved", async () => {
  const h = await completedFixture()
  await writeFile(join(h.path, REL, "SCOPE.md"), "changed scope\n")
  await writeFile(join(h.path, REL, "extra.md"), "new record\n")
  await writeFile(join(h.path, "unaccepted.ts"), "preserve this work\n")
  const logs: string[] = []
  const release = await acquireLock(h.root, SLUG)
  try {
    expect(
      await preserveIntegrationEdits(h.root, h.plan, h.config, (line) => logs.push(line)),
    ).toBe(await revParse(h.path, "HEAD"))
    expect(logs.some((line) => line.includes("Discarded unauthorized plan-record edits"))).toBe(
      true,
    )
  } finally {
    await release()
  }
  expect(await readFile(join(h.path, REL, "SCOPE.md"), "utf8")).toBe("# Approved scope\n")
  expect(await Bun.file(join(h.path, REL, "extra.md")).exists()).toBe(false)
  expect(await readFile(join(h.path, "unaccepted.ts"), "utf8")).toBe("preserve this work\n")
  expect(await gitOk(h.path, ["status", "--porcelain"])).toBe("")
})

test("plan-record-only interrupted edits are discarded without an empty preservation commit", async () => {
  const h = await completedFixture()
  const head = await revParse(h.path, "HEAD")
  await writeFile(join(h.path, REL, "SCOPE.md"), "changed scope\n")
  const release = await acquireLock(h.root, SLUG)
  try {
    expect(await preserveIntegrationEdits(h.root, h.plan, h.config)).toBeUndefined()
  } finally {
    await release()
  }
  expect(await revParse(h.path, "HEAD")).toBe(head)
  expect(await readFile(join(h.path, REL, "SCOPE.md"), "utf8")).toBe("# Approved scope\n")
})

test.each([
  "pending",
  "active",
  "wrong-branch",
  "operation",
  "missing-landing",
  "base-dirty",
  "base-branch",
])("interrupted integration recovery fails closed for %s", async (kind) => {
  const h = await completedFixture()
  const before = await revParse(h.path, "HEAD")
  await writeFile(join(h.path, "unaccepted.ts"), "preserve this work\n")
  if (kind === "pending") {
    h.checkpoint.tasks.b.stage = "failed"
  }
  if (kind === "active") {
    h.checkpoint.phase = "integrating"
  }
  if (kind === "wrong-branch") {
    await gitOk(h.path, ["checkout", "-b", "unowned"])
  }
  if (kind === "operation") {
    await writeFile(
      (
        await gitOk(h.path, ["rev-parse", "--path-format=absolute", "--git-path", "MERGE_HEAD"])
      ).trim(),
      before,
    )
  }
  if (kind === "missing-landing") {
    h.checkpoint.tasks.b.landingOid = undefined
  }
  if (kind === "base-dirty") {
    await writeFile(join(h.root, "user.ts"), "unrelated user work\n")
  }
  if (kind === "base-branch") {
    await gitOk(h.root, ["checkout", "-b", "other-base"])
  }
  await saveCheckpoint(h.root, h.checkpoint)
  await expect(preserveIntegrationEdits(h.root, h.plan, h.config)).rejects.toThrow()
  expect(await revParse(h.path, "HEAD")).toBe(before)
  expect(await readFile(join(h.path, "unaccepted.ts"), "utf8")).toBe("preserve this work\n")
  expect(await revParse(h.root, "HEAD")).toBe(h.published)
})

test.each(["base-dirty", "base-branch"])(
  "base checkout drift (%s) names the preservation phase, not a readiness proof",
  async (kind) => {
    const h = await completedFixture()
    await writeFile(join(h.path, "unaccepted.ts"), "preserve this work\n")
    if (kind === "base-dirty") {
      await writeFile(join(h.root, "user.ts"), "unrelated user work\n")
    }
    if (kind === "base-branch") {
      await gitOk(h.root, ["checkout", "-b", "other-base"])
    }
    const failure = preserveIntegrationEdits(h.root, h.plan, h.config)
    await expect(failure).rejects.toThrow(
      "Execution baseline checkout changed before preserving interrupted integration edits",
    )
    await expect(failure).rejects.not.toThrow("readiness proof")
  },
)

test("ordinary pending-task checkouts remain dirty-admission blockers", async () => {
  const h = await fixture()
  await recoverFactoryRun(h.root, "4")
  await writeFile(join(h.taskPath, "pending.ts"), "unaccepted task work\n")
  const plan = await loadPlan(join(h.root, REL))
  plan.relPath = REL
  await expect(verifyFactoryRunAdmission(h.root, plan, parseFactoryConfig(""))).rejects.toThrow(
    "dirty",
  )
})

test("recovery preserves unlanded implementation while refreshing records and allowing an idempotent resume", async () => {
  const h = await fixture()
  await writeFile(join(h.taskPath, "implementation.ts"), "export const preserved = true\n")
  const implementation = await commitAll(h.taskPath, "chore: fixture")
  await recoverFactoryRun(h.root, "4")
  expect(await readFile(join(h.taskPath, "implementation.ts"), "utf8")).toBe(
    "export const preserved = true\n",
  )
  expect(await readFile(join(h.taskPath, REL, "PLAN.md"), "utf8")).toBe(
    "# Published execution manifest\n",
  )
  await gitOk(h.taskPath, ["merge-base", "--is-ancestor", implementation, "HEAD"])
  await gitOk(h.taskPath, ["merge-base", "--is-ancestor", h.published, "HEAD"])
  expect((await loadCheckpoint(h.root, SLUG))?.tasks).toEqual(h.checkpoint.tasks)
  expect(await revParse(h.root, "HEAD")).toBe(h.published)
  const head = await revParse(h.taskPath, "HEAD")
  expect(await recoverFactoryRun(h.root, "4")).toContain("already current")
  expect(await revParse(h.taskPath, "HEAD")).toBe(head)
})

test("recovery incorporates unrelated base changes and preserves unrelated user edits", async () => {
  const h = await fixture()
  await writeFile(join(h.root, "base.ts"), "export const base = true\n")
  const published = await commitAll(h.root, "chore: fixture")
  await writeFile(join(h.root, "base.ts"), "user work\n")
  await writeFile(join(h.root, "user.txt"), "unstaged\n")
  const before = await gitOk(h.root, ["status", "--porcelain"])
  await recoverFactoryRun(h.root, "4")
  expect(await readFile(join(h.taskPath, "base.ts"), "utf8")).toBe("export const base = true\n")
  expect(await readFile(join(h.root, "base.ts"), "utf8")).toBe("user work\n")
  expect(await gitOk(h.root, ["status", "--porcelain"])).toBe(before)
  expect((await loadCheckpoint(h.root, SLUG))?.base).toBe(published)
})

test("repair preserves accepted integration work without falsely publishing it and proves safe continuation", async () => {
  const h = await fixture()
  await mkdir(join(h.path, "src"))
  await writeFile(join(h.path, "src/a.ts"), "export const a = true\n")
  const accepted = await commitAll(h.path, "chore: fixture")
  await writeFile(
    join(h.path, REL, "tasks/0101-a.md"),
    packet("a")
      .replace("status: todo", "status: done")
      .replace('merged_as: ""', `merged_as: "${accepted}"`),
  )
  const integration = await commitAll(h.path, "chore: fixture")
  await writeFile(join(h.root, REL, "tasks/0101-a.md"), packet("a"))
  const published = await commitAll(h.root, "chore: fixture")
  required(h.checkpoint.tasks.a, "h checkpoint tasks a").landingOid = accepted
  await saveCheckpoint(h.root, h.checkpoint)
  await expect(verifyFactoryRunRecovery(h.root, SLUG)).rejects.toThrow("cannot resume safely")

  await recoverFactoryRun(h.root, "4")
  await verifyFactoryRunRecovery(h.root, SLUG)
  const saved = required(await loadCheckpoint(h.root, SLUG), "await loadCheckpoint h root SLUG")
  expect(saved.tasks).toEqual(h.checkpoint.tasks)
  expect(saved.base).toBe(published)
  expect(await revParse(h.root, "HEAD")).toBe(published)
  expect((await loadPlan(join(h.root, REL))).tasks[0]?.status).toBe("todo")
  const resumed = await loadPlan(join(h.path, REL))
  expect(resumed.tasks[0]?.status).toBe("done")
  expect(resumed.tasks[0]?.mergedAs).toBe(accepted)
  expect(resumed.tasks[1]?.status).toBe("todo")
  expect(await readFile(join(h.path, "src/a.ts"), "utf8")).toBe("export const a = true\n")
  await gitOk(h.path, ["merge-base", "--is-ancestor", integration, "HEAD"])
  await gitOk(h.path, ["merge-base", "--is-ancestor", published, "HEAD"])
  resumed.relPath = REL
  expect(await repairRunPlanRecord(h.path, resumed, saved)).toEqual({ changes: [] })
  expect(await recoverFactoryRun(h.root, "4")).toContain("already current")
})

test("repair refreshes broken integration records even when the saved base is already current", async () => {
  const h = await fixture()
  h.checkpoint.base = h.published
  await saveCheckpoint(h.root, h.checkpoint)
  await expect(verifyFactoryRunRecovery(h.root, SLUG)).rejects.toThrow(
    "preserved work needs repair",
  )
  expect(await recoverFactoryRun(h.root, "4")).toContain("Recovered")
  await verifyFactoryRunRecovery(h.root, SLUG)
  expect(await recoverFactoryRun(h.root, "4")).toContain("already current")
})

test("repair retains owned run history while updating approved status records", async () => {
  const h = await fixture()
  const notes = "## Factory runs\n\nStopped with accepted work preserved.\n"
  await writeFile(
    join(h.path, REL, "STATUS.md"),
    `---\nstatus: in_progress\n---\n# Old status\n\n${notes}`,
  )
  await commitAll(h.path, "chore: fixture")
  await recoverFactoryRun(h.root, "4")
  expect(await readFile(join(h.path, REL, "STATUS.md"), "utf8")).toContain(notes)
  await verifyFactoryRunRecovery(h.root, SLUG)
})

test.each(["missing OID", "unreachable OID"])(
  "repair refuses %s accepted progress without mutation",
  async (kind) => {
    const h = await fixture()
    if (kind === "missing OID") {
      required(h.checkpoint.tasks.a, "h checkpoint tasks a").landingOid = undefined
    } else {
      required(h.checkpoint.tasks.a, "h checkpoint tasks a").landingOid = h.published
    }
    await saveCheckpoint(h.root, h.checkpoint)
    const before = await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")
    await expect(recoverFactoryRun(h.root, "4")).rejects.toThrow(
      (kind === "missing OID" && "has no landing OID") || "is not on the integration branch",
    )
    expect(await revParse(h.path, "HEAD")).toBe(h.oldHead)
    expect(await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")).toBe(before)
  },
)

test("continuation proof handles absent and finished runs but refuses active or unowned runs", async () => {
  const h = await fixture()
  await verifyFactoryRunRecovery(h.root, "0099-absent")
  h.checkpoint.phase = "landed"
  await saveCheckpoint(h.root, h.checkpoint)
  await verifyFactoryRunRecovery(h.root, SLUG)
  h.checkpoint.phase = "running"
  await saveCheckpoint(h.root, h.checkpoint)
  await expect(verifyFactoryRunRecovery(h.root, SLUG)).rejects.toThrow("still active")
  h.checkpoint.phase = "failed"
  await saveCheckpoint(h.root, h.checkpoint)
  await recoverFactoryRun(h.root, "4")
  const saved = required(await loadCheckpoint(h.root, SLUG), "await loadCheckpoint h root SLUG")
  saved.integrationWorktree = h.root
  await saveCheckpoint(h.root, saved)
  await expect(verifyFactoryRunRecovery(h.root, SLUG)).rejects.toThrow("outside factory ownership")
})

test("continuation proof refuses unsafe targets, live locks and user edits without changing them", async () => {
  const h = await fixture()
  await recoverFactoryRun(h.root, "4")
  await expect(verifyFactoryRunRecovery(h.root, "../outside")).rejects.toThrow(
    "invalid repair target",
  )
  const release = await acquireLock(h.root, SLUG)
  try {
    await expect(verifyFactoryRunRecovery(h.root, SLUG)).rejects.toThrow("appears active")
  } finally {
    await release()
  }
  await writeFile(join(h.root, "user.txt"), "keep my work\n")
  const checkpoint = await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")
  await expect(verifyFactoryRunRecovery(h.root, SLUG)).rejects.toThrow("uncommitted user changes")
  expect(await readFile(join(h.root, "user.txt"), "utf8")).toBe("keep my work\n")
  expect(await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")).toBe(checkpoint)
})

test("repair recovers the stale saved baseline itself, so one architect pass and one fresh review accept it", async () => {
  const h = await fixture()
  await mkdir(join(h.taskPath, "src"))
  await writeFile(join(h.taskPath, "src/b.ts"), "export const b = true\n")
  await commitAll(h.taskPath, "chore: fixture")
  await repairFeasibilityManifest(h.root)
  const sessions = repairSessionHarness(h.root)
  sessions.setWorker(async (role) => {
    if (role === "reviewer") {
      await gitOk(h.root, ["diff", "--check"])
      const review = JSON.stringify({
        verdict: "ACCEPT",
        findings: [],
        targets: [SLUG],
        checks: [{ command: "git diff --check", exitCode: 0, output: "" }],
      })
      return `Independently verified.\n\`\`\`json\n${review}\n\`\`\`\nReview finished.`
    }
    return `All verification passed.\n\`\`\`json\n${completeReport("Document fix complete")}\n\`\`\``
  })
  const driver = new RepairDriver({
    api: {
      ...sessions.api,
      environment: () => Promise.resolve(),
      clearEnvironment: () => Promise.resolve(),
    },
    root: h.root,
    parentId: "coordinator",
    brief: "Repair interrupted implementation",
    config: parseFactoryConfig(""),
    models: {
      orchestrator: "test/main#high",
      architect: "test/main#high",
    },
    turns: { retries: 0, backoffMs: 0 },
    requiredTargets: await repairRequiredTargets(h.root, ""),
  })
  const { signal } = new AbortController()
  try {
    const repaired = await driver.advance("", signal)
    expect(repaired.stage).toBe("review")
    expect(repaired.evidence).toContain(`Host baseline recovery:\nRecovered ${SLUG}`)
    expect((await driver.advance("Verify safe continuation", signal)).outcome?.ok).toBe(true)
    await verifyFactoryRunRecovery(h.root, SLUG)
    expect(sessions.create).toHaveBeenCalledTimes(ONE_REPAIR_REVIEW_ROUND)
  } finally {
    await driver.dispose()
  }
})

test("a repository change during the final continuation proof is rejected after independent ACCEPT", async () => {
  const h = await fixture()
  await mkdir(join(h.taskPath, "src"))
  await writeFile(join(h.taskPath, "src/b.ts"), "export const b = true\n")
  await commitAll(h.taskPath, "chore: fixture")
  await repairFeasibilityManifest(h.root)
  await recoverFactoryRun(h.root, "4")
  // A configured role model makes the continuation proof consult the catalog lookup.
  await mkdir(join(h.root, ".git/info"), { recursive: true })
  await appendFile(join(h.root, ".git/info/exclude"), "/.makina/factory.toml\n")
  await writeFile(
    join(h.root, ".makina/factory.toml"),
    `${DEVELOP_FACTORY_CONFIG}[models]\narchitect = "test/main#high"\n`,
  )
  const sessions = repairSessionHarness(h.root)
  sessions.setWorker((role) => {
    if (role !== "reviewer") {
      return Promise.resolve(completeReport("Repair complete"))
    }
    const review = JSON.stringify({
      verdict: "ACCEPT",
      findings: [],
      targets: [SLUG],
      checks: [{ command: "git diff --check", exitCode: 0, output: "" }],
    })
    return Promise.resolve(`\`\`\`json\n${review}\n\`\`\``)
  })
  const driver = new RepairDriver({
    api: {
      ...sessions.api,
      environment: () => Promise.resolve(),
      clearEnvironment: () => Promise.resolve(),
    },
    root: h.root,
    parentId: "coordinator",
    brief: "Repair interrupted implementation",
    config: { ...parseFactoryConfig(DEVELOP_FACTORY_CONFIG), integrationReviewIterations: 1 },
    models: { orchestrator: "test/main#high", architect: "test/main#high" },
    turns: { retries: 0, backoffMs: 0 },
    // A shared Git control edit during the proof changes the repair snapshot without dirtying status.
    modelExists: async (_model, root) => {
      await appendFile(join(root, ".git/info/exclude"), "# changed during proof\n")
      return true
    },
    requiredTargets: await repairRequiredTargets(h.root, ""),
  })
  const { signal } = new AbortController()
  try {
    expect(await driver.advance("", signal)).toMatchObject({ stage: "review" })
    const outcome = await driver.advance("", signal)
    expect(outcome.outcome?.ok).toBe(false)
    expect(outcome.evidence).toContain(
      "Repository changed during the final continuation proof; obtain fresh review",
    )
  } finally {
    await driver.dispose()
  }
})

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

test.each(["base", "plan", "task", "conflict", "completion", "ownership", "active"])(
  "refuses unsafe %s recovery before changing any checkout or checkpoint",
  async (kind) => {
    const h = await fixture()
    if (kind === "base") {
      await writeFile(join(h.root, REL, "STATUS.md"), "user work\n")
    }
    if (kind === "plan") {
      await writeFile(join(h.path, "user.txt"), "keep\n")
    }
    if (kind === "task") {
      await writeFile(join(h.taskPath, "user.txt"), "keep\n")
    }
    if (kind === "conflict") {
      await writeFile(join(h.taskPath, "implementation.ts"), "keep\n")
      await commitAll(h.taskPath, "chore: fixture")
      await writeFile(join(h.root, "implementation.ts"), "different\n")
      await commitAll(h.root, "chore: fixture")
    }
    if (kind === "completion") {
      required(h.checkpoint.tasks.a, "h checkpoint tasks a").landingOid = "not-a-commit"
    }
    if (kind === "ownership") {
      h.checkpoint.integrationWorktree = h.root
    }
    if (kind === "active") {
      h.checkpoint.phase = "running"
    }
    await saveCheckpoint(h.root, h.checkpoint)
    const before = await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")
    const head = await revParse(h.path, "HEAD")
    const taskHead = await revParse(h.taskPath, "HEAD")
    const refusal = recoverFactoryRun(h.root, "4")
    if (kind === "conflict") {
      await expect(refusal).rejects.toThrow(CONFLICT_REFUSAL)
    } else {
      await expect(refusal).rejects.toThrow()
    }
    expect(await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")).toBe(before)
    expect(await revParse(h.path, "HEAD")).toBe(head)
    expect(await revParse(h.taskPath, "HEAD")).toBe(taskHead)
  },
)

test("refuses recovery over a plan record hidden by a self-ignoring nested .gitignore", async () => {
  const h = await fixture()
  // `*` ignores both the forged file and the .gitignore itself, so a plain status shows nothing.
  await mkdir(join(h.root, REL, "hidden"))
  await writeFile(join(h.root, REL, "hidden/.gitignore"), "*\n")
  await writeFile(join(h.root, REL, "hidden/forged.txt"), "forged\n")
  expect((await gitOk(h.root, ["status", "--porcelain", "--", REL])).trim()).toBe("")
  const before = await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")
  const head = await revParse(h.path, "HEAD")
  await expect(recoverFactoryRun(h.root, "4")).rejects.toThrow(
    "refused: recovery requires clean published plan records",
  )
  expect(await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")).toBe(before)
  expect(await revParse(h.path, "HEAD")).toBe(head)
})

/** Recovery refusals that guard foreign or hijacked checkouts, each with its exact message. */
const OWNERSHIP_REFUSALS: [
  string,
  (h: Awaited<ReturnType<typeof fixture>>) => Promise<string> | string,
][] = [
  [
    "a root checkout on a non-base branch",
    async (h) => {
      await gitOk(h.root, ["switch", "-q", "-c", "elsewhere"])
      return "refused: recovery must run on the saved, configured base branch"
    },
  ],
  [
    "a saved base branch that differs from the configured base",
    (h) => {
      h.checkpoint.baseBranch = "main"
      return "refused: recovery must run on the saved, configured base branch"
    },
  ],
  [
    "a published completion landed off the base",
    async (h) => {
      const record = join(h.root, REL, "tasks/0101-a.md")
      await writeFile(
        record,
        withFrontmatter(await readFile(record, "utf8"), {
          [MERGED_AS_KEY]: JSON.stringify(h.oldHead),
        }),
      )
      await commitAll(h.root, "chore: fixture")
      return `refused: landing ${h.oldHead} of completed task a is not on the base`
    },
  ],
  [
    "a pending task branch checked out outside its factory checkout",
    async (h) => {
      await gitOk(h.root, ["worktree", "remove", "--force", h.taskPath])
      await gitOk(h.root, ["worktree", "prune"])
      const foreign = join(slugDir(h.root, SLUG), "foreign")
      await gitOk(h.root, [
        "worktree",
        "add",
        foreign,
        required(h.checkpoint.tasks.b, "h checkpoint tasks b").branch,
      ])
      return `refused: owned branch ${required(h.checkpoint.tasks.b, "h checkpoint tasks b").branch} is checked out outside its factory checkout`
    },
  ],
  [
    "a saved task checkout outside factory ownership",
    (h) => {
      required(h.checkpoint.tasks.b, "h checkpoint tasks b").worktree = h.root
      return "refused: saved task b is outside factory ownership"
    },
  ],
  [
    "a saved task branch outside factory ownership",
    (h) => {
      required(h.checkpoint.tasks.b, "h checkpoint tasks b").branch = "develop"
      return "refused: saved task b is outside factory ownership"
    },
  ],
]

test.each(OWNERSHIP_REFUSALS)(
  "refuses recovery over %s without changing any checkout or checkpoint",
  async (_kind, arrange) => {
    const h = await fixture()
    const refusal = await arrange(h)
    await saveCheckpoint(h.root, h.checkpoint)
    const before = await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")
    const rootHead = await revParse(h.root, "HEAD")
    const head = await revParse(h.path, "HEAD")
    const taskBranch = `refs/heads/makina/${SLUG}/b`
    const taskHead = await revParse(h.root, taskBranch)
    await expect(recoverFactoryRun(h.root, "4")).rejects.toThrow(refusal)
    expect(await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")).toBe(before)
    expect(await revParse(h.root, "HEAD")).toBe(rootHead)
    expect(await revParse(h.path, "HEAD")).toBe(head)
    expect(await revParse(h.root, taskBranch)).toBe(taskHead)
    expect(
      (await readdir(slugDir(h.root, SLUG))).filter((name) => name.startsWith("recovery-")),
    ).toEqual([])
  },
)

test("a checkout changed between admission and its rewrite stops recovery before it is moved", async () => {
  const h = await fixture()
  // A real repository hook is the seam: advancing the integration checkout runs post-merge,
  // which edits the pending task checkout after recovery admitted it clean.
  const hooks = join(slugDir(h.root, SLUG), "hooks")
  await mkdir(hooks, { recursive: true })
  const hook = join(hooks, "post-merge")
  const target = JSON.stringify(join(h.taskPath, "user.txt"))
  await writeFile(hook, `#!/bin/sh\nprintf 'edited during recovery\\n' > ${target}\n`)
  await chmod(hook, EXECUTABLE_MODE)
  await gitOk(h.root, ["config", "core.hooksPath", hooks])
  const before = await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")
  const taskHead = await revParse(h.taskPath, "HEAD")
  await expect(recoverFactoryRun(h.root, "4")).rejects.toThrow(
    `refused: checkout changed during recovery: ${h.taskPath}`,
  )
  expect(await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")).toBe(before)
  expect(await revParse(h.taskPath, "HEAD")).toBe(taskHead)
  expect(await readFile(join(h.taskPath, "user.txt"), "utf8")).toBe("edited during recovery\n")
})

test("a live run lock prevents recovery", async () => {
  const h = await fixture()
  const release = await acquireLock(h.root, SLUG)
  try {
    await expect(recoverFactoryRun(h.root, "4")).rejects.toThrow("appears active")
  } finally {
    await release()
  }
})

test.each(["moved", "pinned"] as const)(
  "recovery makes every checkout descend from a tree-neutral new base (checkpoint base %s)",
  async (state) => {
    const h = await fixture()
    await recoverFactoryRun(h.root, "4")
    await gitOk(h.root, ["commit", "-q", "--allow-empty", "-m", "chore: tree-neutral base"])
    const base = await revParse(h.root, "HEAD")
    if (state === "pinned") {
      // A run an earlier recovery left pinned to the new base without that base in its history.
      await saveCheckpoint(h.root, {
        ...required(await loadCheckpoint(h.root, SLUG), "await loadCheckpoint h root SLUG"),
        base,
      })
    }
    const trees = await Promise.all(
      [h.path, h.taskPath].map((path) => revParse(path, "HEAD^{tree}")),
    )
    expect(await recoverFactoryRun(h.root, "4")).toContain(`Recovered ${SLUG} at ${base}`)
    await Promise.all(
      [h.path, h.taskPath].map(async (path, index) => {
        await gitOk(path, ["merge-base", "--is-ancestor", base, "HEAD"])
        expect(await revParse(path, "HEAD^{tree}")).toBe(required(trees[index], "trees index"))
      }),
    )
    expect((await loadCheckpoint(h.root, SLUG))?.base).toBe(base)
    const head = await revParse(h.path, "HEAD")
    expect(await recoverFactoryRun(h.root, "4")).toContain("already current")
    expect(await revParse(h.path, "HEAD")).toBe(head)
  },
)

test("recovery is idempotent after a crash before the checkpoint save, without rewriting recovered commits", async () => {
  const h = await fixture()
  await recoverFactoryRun(h.root, "4")
  const head = await revParse(h.path, "HEAD")
  await saveCheckpoint(h.root, h.checkpoint)
  await recoverFactoryRun(h.root, "4")
  expect(await revParse(h.path, "HEAD")).toBe(head)
  expect((await loadCheckpoint(h.root, SLUG))?.base).toBe(h.published)
})

test("baseline recovery starts a fresh integration campaign for the repaired contract", async () => {
  const h = await fixture()
  h.checkpoint.failureReason = "round 12: protected plan-record change"
  h.checkpoint.integration = {
    rounds: 12,
    stalled: 1,
    lastFindings: 2,
    reviewedHead: h.oldHead,
    openFindings: [{ title: "superseded finding", severity: "major" }],
  }
  await saveCheckpoint(h.root, h.checkpoint)
  await recoverFactoryRun(h.root, "4")
  const saved = await loadCheckpoint(h.root, SLUG)
  expect(saved?.base).toBe(h.published)
  expect(saved?.integration).toBeUndefined()
  expect(saved?.failureReason).toContain(`baseline recovered at ${h.published}`)
  expect(saved?.failureReason).toContain("previous failure: round 12: protected plan-record change")
})

test("a clean checkout with an unresolved Git operation is not mutated", async () => {
  const h = await fixture()
  const marker = (
    await gitOk(h.taskPath, [
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      "CHERRY_PICK_HEAD",
    ])
  ).trim()
  await writeFile(marker, `${h.oldHead}\n`)
  await expect(recoverFactoryRun(h.root, "4")).rejects.toThrow("unresolved Git operation")
  expect((await loadCheckpoint(h.root, SLUG))?.base).toBe(h.checkpoint.base)
  expect(await revParse(h.path, "HEAD")).toBe(h.oldHead)
})

test("the repair tool recovers the invoking session repository and returns explicit failures", async () => {
  const h = await fixture()
  const { context, tools } = pluginRegistry<RepairTool>({
    session: { get: () => Promise.resolve({ location: { directory: h.root } }) },
  })
  const dispose = await setupMakina(withPluginHooks(context).context)
  try {
    const tool = tools.get("repair")
    if (!tool) {
      throw new Error("repair tool not registered")
    }
    const execution = { [SESSION_ID_FIELD]: "invoking-session" }
    expect(JSON.parse((await tool.execute({ plan: "4" }, execution)).content)).toMatchObject({
      ok: true,
    })
    expect((await loadCheckpoint(h.root, SLUG))?.base).toBe(h.published)
    expect(JSON.parse((await tool.execute({}, execution)).content)).toMatchObject({
      ok: false,
      error: "plan is required",
    })
    expect(JSON.parse((await tool.execute({ plan: "missing" }, execution)).content)).toMatchObject({
      ok: false,
    })
  } finally {
    await dispose()
  }
})

test("staged-only interrupted edits are preserved in one staging commit without a failing empty commit", async () => {
  const h = await completedFixture()
  const head = await revParse(h.path, "HEAD")
  await writeFile(join(h.path, "staged.ts"), "staged-only bytes\n")
  await gitOk(h.path, ["add", "staged.ts"])
  const release = await acquireLock(h.root, SLUG)
  try {
    const preserved = await preserveIntegrationEdits(h.root, h.plan, h.config)
    expect(preserved).toBe(await revParse(h.path, "HEAD"))
  } finally {
    await release()
  }
  expect(await gitOk(h.path, ["log", "-1", "--format=%s"])).toBe(
    "chore: preserve unaccepted integration staging\n",
  )
  expect(await revParse(h.path, "HEAD^")).toBe(head)
  expect(await gitOk(h.path, ["show", "HEAD:staged.ts"])).toBe("staged-only bytes\n")
  expect(await gitOk(h.path, ["status", "--porcelain"])).toBe("")
})

test("repair acceptance pins resumable integration edits while recovery refuses to move them", async () => {
  const h = await completedFixture()
  expect(await recoverFactoryRun(h.root, "4")).toContain("Recovered")
  await verifyFactoryRunRecovery(h.root, SLUG)
  const head = await revParse(h.path, "HEAD")
  await writeFile(join(h.path, "unaccepted.ts"), "resumable work\n")
  await verifyFactoryRunRecovery(h.root, SLUG)
  expect(await revParse(h.path, "HEAD")).toBe(head)
  expect(await readFile(join(h.path, "unaccepted.ts"), "utf8")).toBe("resumable work\n")
  const state = await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")
  await writeFile(join(h.root, "base.ts"), "advance the base\n")
  await commitAll(h.root, "chore: fixture")
  await expect(recoverFactoryRun(h.root, "4")).rejects.toThrow(
    "holds resumable interrupted integration edits; resume implementation to preserve them",
  )
  expect(await revParse(h.path, "HEAD")).toBe(head)
  expect(await readFile(join(h.path, "unaccepted.ts"), "utf8")).toBe("resumable work\n")
  expect(await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")).toBe(state)
})

test("recovery refuses a rewritten saved base with an explicit ancestry reason", async () => {
  const h = await fixture()
  h.checkpoint.base = (
    await gitOk(h.root, ["commit-tree", "HEAD^{tree}", "-m", "test: rewritten base"])
  ).trim()
  await saveCheckpoint(h.root, h.checkpoint)
  await expect(recoverFactoryRun(h.root, "4")).rejects.toThrow(
    `refused: saved base ${h.checkpoint.base} is no longer an ancestor of HEAD ${h.published}`,
  )
  expect(await revParse(h.path, "HEAD")).toBe(h.oldHead)
})

test("recovery honours an approved amendment made after tasks landed", async () => {
  const h = await completedFixture()
  await writeFile(join(h.path, REL, "SCOPE.md"), "# Amended scope\n")
  const amendment = await commitAll(h.path, "chore: fixture")
  h.checkpoint.planApproved = amendment
  await saveCheckpoint(h.root, h.checkpoint)
  await writeFile(join(h.root, "base.ts"), "advance the base\n")
  const published = await commitAll(h.root, "chore: fixture")
  expect(await recoverFactoryRun(h.root, "4")).toContain(`Recovered ${SLUG} at ${published}`)
  expect(await readFile(join(h.path, REL, "SCOPE.md"), "utf8")).toBe("# Amended scope\n")
  expect(await readFile(join(h.path, "base.ts"), "utf8")).toBe("advance the base\n")
  const records = await loadPlan(join(h.path, REL))
  expect(records.tasks.map((task) => `${task.status} ${task.mergedAs}`)).toEqual([
    `done ${required(h.checkpoint.tasks.a, "h checkpoint tasks a").landingOid}`,
    `done ${required(h.checkpoint.tasks.b, "h checkpoint tasks b").landingOid}`,
  ])
  await gitOk(h.path, ["merge-base", "--is-ancestor", amendment, "HEAD"])
  await verifyFactoryRunRecovery(h.root, SLUG)
})

test("recovery refuses a published plan record that drifted after the approved amendment", async () => {
  const h = await completedFixture()
  await writeFile(join(h.path, REL, "SCOPE.md"), "# Amended scope\n")
  const amendment = await commitAll(h.path, "chore: fixture")
  h.checkpoint.planApproved = amendment
  await saveCheckpoint(h.root, h.checkpoint)
  await writeFile(join(h.root, REL, "SCOPE.md"), "# Unapproved published scope\n")
  await commitAll(h.root, "chore: fixture")
  const state = await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")
  await expect(recoverFactoryRun(h.root, "4")).rejects.toThrow(
    "published plan record changed after the approved amendment",
  )
  expect(await revParse(h.path, "HEAD")).toBe(amendment)
  expect(await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")).toBe(state)
})

test("a repair's recovery lets its changed published plan record supersede the in-run amendment", async () => {
  const h = await completedFixture()
  await writeFile(join(h.path, REL, "SCOPE.md"), "# Amended scope\n")
  const amendment = await commitAll(h.path, "chore: fixture")
  h.checkpoint.planApproved = amendment
  await saveCheckpoint(h.root, h.checkpoint)
  await writeFile(join(h.root, REL, "SCOPE.md"), "# Repaired published scope\n")
  const repaired = await commitAll(h.root, "chore: fixture")
  const report = await recoverRepairedRun(h.root, SLUG)
  expect(report).toContain(`Recovered ${SLUG} at ${repaired}`)
  expect(report).toContain(
    "the repaired published plan record superseded the run's in-run amendment",
  )
  const saved = await loadCheckpoint(h.root, SLUG)
  expect(saved?.planApproved).toBeUndefined()
  expect(saved?.base).toBe(repaired)
  expect(await readFile(join(h.path, REL, "SCOPE.md"), "utf8")).toBe("# Repaired published scope\n")
  await verifyFactoryRunRecovery(h.root, SLUG)
})

test("a repair's recovery skips a plan without a recoverable saved run", async () => {
  const h = await fixture()
  h.checkpoint.phase = "landed"
  await saveCheckpoint(h.root, h.checkpoint)
  const state = await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")
  expect(await recoverRepairedRun(h.root, SLUG)).toBeUndefined()
  expect(await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")).toBe(state)
})

test("recovery restores a plan record directory deleted in a preserved checkout", async () => {
  const h = await fixture()
  await gitOk(h.path, ["rm", "-rq", "--", REL])
  await gitOk(h.path, ["commit", "-qm", "chore: delete records"])
  expect(await recoverFactoryRun(h.root, "4")).toContain("Recovered")
  const records = await loadPlan(join(h.path, REL))
  expect(records.tasks.find((task) => task.id === "a")).toMatchObject({
    status: "done",
    mergedAs: required(h.checkpoint.tasks.a, "h checkpoint tasks a").landingOid,
  })
  expect(await readFile(join(h.path, REL, "SCOPE.md"), "utf8")).toBe("# Approved scope\n")
  expect(await readFile(join(h.path, REL, "STATUS.md"), "utf8")).toBe("# Status\n")
  expect(await gitOk(h.path, ["status", "--porcelain"])).toBe("")
  await verifyFactoryRunRecovery(h.root, SLUG)
})

test("recovery reattaches a pending task worktree lost in a crash window and keeps its branch work", async () => {
  const h = await fixture()
  await writeFile(join(h.taskPath, "implementation.ts"), "export const preserved = true\n")
  const implementation = await commitAll(h.taskPath, "chore: fixture")
  await gitOk(h.root, ["worktree", "remove", "--force", h.taskPath])
  const report = await recoverFactoryRun(h.root, "4")
  expect(report).toContain("Recovered")
  expect(report).toContain(`; reattached ${h.taskPath} to makina/${SLUG}/b; backup:`)
  expect(await readFile(join(h.taskPath, "implementation.ts"), "utf8")).toBe(
    "export const preserved = true\n",
  )
  await gitOk(h.taskPath, ["merge-base", "--is-ancestor", implementation, "HEAD"])
  await gitOk(h.root, ["worktree", "remove", "--force", h.taskPath])
  await verifyFactoryRunRecovery(h.root, SLUG)
  expect(await Bun.file(join(h.taskPath, "implementation.ts")).exists()).toBe(false)
  // A current baseline still names the reattachment rather than claiming nothing changed.
  expect(await recoverFactoryRun(h.root, "4")).toBe(
    `Saved baseline for ${SLUG} is already current; reattached ${h.taskPath} to makina/${SLUG}/b.`,
  )
})

test("recovery restarts a pending task with neither worktree nor branch", async () => {
  const h = await fixture()
  await gitOk(h.root, ["worktree", "remove", "--force", h.taskPath])
  await gitOk(h.root, ["branch", "-D", `makina/${SLUG}/b`])
  expect(await recoverFactoryRun(h.root, "4")).toContain("Recovered")
  expect(await Bun.file(h.taskPath).exists()).toBe(false)
  await verifyFactoryRunRecovery(h.root, SLUG)
})

test.each(["unverified landing", "registered", "registered integration"])(
  "recovery fails closed with the actual cause for a %s checkout",
  async (kind) => {
    const h = await fixture()
    const expected = required(
      {
        "unverified landing": `cannot recover task b: committed done record has unverified landing OID ${h.oldHead}; it must be the head of the task branch makina/${SLUG}/b`,
        registered: "still registered with Git",
        "registered integration": `still registered with Git; prune the stale worktree before repair: ${h.path}`,
      }[kind],
      "unverified landing cannot recover task b committed done record has unverified landing OID h oldHead it must be the head of the task branch makina SLUG b registered still registered with Git registered integration still registered with Git prune the stale worktree before repair h path kind",
    )
    if (kind === "unverified landing") {
      // The claimed commit is reachable from the integration head but is not the task branch head.
      const record = join(h.path, REL, "tasks/0102-b.md")
      await writeFile(
        record,
        withFrontmatter(await readFile(record, "utf8"), {
          status: "done",
          [MERGED_AS_KEY]: h.oldHead,
        }),
      )
      await commitAll(h.path, "chore: fixture")
    }
    if (kind === "registered") {
      await rm(h.taskPath, { recursive: true, force: true })
    }
    if (kind === "registered integration") {
      await rm(h.path, { recursive: true, force: true })
    }
    const state = await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")
    await expect(recoverFactoryRun(h.root, "4")).rejects.toThrow(expected)
    expect(await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")).toBe(state)
  },
)

test("recovery adopts a crash-window landing that names the task branch head", async () => {
  const h = await fixture()
  await writeFile(join(h.taskPath, "b.ts"), "export const b = true\n")
  const landing = await commitAll(h.taskPath, "chore: fixture")
  await gitOk(h.path, ["merge", "-q", "--no-ff", "-m", "chore: merge b", `makina/${SLUG}/b`])
  const record = join(h.path, REL, "tasks/0102-b.md")
  await writeFile(
    record,
    withFrontmatter(await readFile(record, "utf8"), { status: "done", [MERGED_AS_KEY]: landing }),
  )
  await commitAll(h.path, "chore: fixture")
  expect(await recoverFactoryRun(h.root, "4")).toContain(
    `adopted verified landing(s): b at ${landing}`,
  )
  const saved = required(await loadCheckpoint(h.root, SLUG), "await loadCheckpoint h root SLUG")
  expect(saved.tasks.b).toMatchObject({ stage: "done", landingOid: landing })
  // The landed task's branch is evidence, never advanced as pending work.
  expect(await revParse(h.root, `makina/${SLUG}/b`)).toBe(landing)
  const records = await loadPlan(join(h.path, REL))
  expect(records.tasks.find((task) => task.id === "b")).toMatchObject({
    status: "done",
    mergedAs: landing,
  })
  await verifyFactoryRunRecovery(h.root, SLUG)
  expect(await recoverFactoryRun(h.root, "4")).toContain("already current")
})

test("recovery reattaches an unregistered integration checkout to its preserved plan branch", async () => {
  const h = await fixture()
  await gitOk(h.root, ["worktree", "remove", "--force", h.path])
  expect(await recoverFactoryRun(h.root, "4")).toContain("Recovered")
  expect(await gitOk(h.path, ["branch", "--show-current"])).toBe(`plan/${SLUG}\n`)
  await gitOk(h.path, ["merge-base", "--is-ancestor", h.oldHead, "HEAD"])
  await gitOk(h.path, ["merge-base", "--is-ancestor", h.published, "HEAD"])
  const recovered = await revParse(h.path, "HEAD")
  // Verification judges an absent checkout from its branch without reattaching it.
  await gitOk(h.root, ["worktree", "remove", "--force", h.path])
  await verifyFactoryRunRecovery(h.root, SLUG)
  expect(await Bun.file(join(h.path, REL, "STATUS.md")).exists()).toBe(false)
  const plan = await loadPlan(join(h.root, REL))
  const config = parseFactoryConfig(DEVELOP_FACTORY_CONFIG)
  const admission = await verifyFactoryRunAdmission(h.root, plan, config)
  expect(admission.integration?.path).toBe(h.path)
  expect(admission.overlay).toBeUndefined()
  const release = await acquireLock(h.root, SLUG)
  try {
    expect(await preserveIntegrationEdits(h.root, plan, config)).toBeUndefined()
  } finally {
    await release()
  }
  const baseline = await verifiedExecutionBaseline(h.root, plan, config, noop)
  expect(baseline.ref).toBe(recovered)
  await baseline.unchanged()
  expect(await recoverFactoryRun(h.root, "4")).toBe(
    `Saved baseline for ${SLUG} is already current; reattached ${h.path} to plan/${SLUG}.`,
  )
  expect(await revParse(h.path, "HEAD")).toBe(recovered)
})

test("recovery creates a missing integration checkout and branch from the pinned base", async () => {
  const h = await fixture()
  await gitOk(h.root, ["worktree", "remove", "--force", h.path])
  await gitOk(h.root, ["branch", "-D", `plan/${SLUG}`])
  await gitOk(h.root, ["worktree", "remove", "--force", h.taskPath])
  await gitOk(h.root, ["branch", "-D", `makina/${SLUG}/b`])
  const saved = h.checkpoint
  saved.tasks = { b: required(saved.tasks.b, "saved tasks b") }
  await saveCheckpoint(h.root, saved)
  const plan = await loadPlan(join(h.root, REL))
  await expect(
    verifyFactoryRunAdmission(h.root, plan, parseFactoryConfig(DEVELOP_FACTORY_CONFIG)),
  ).rejects.toThrow("repair its saved run first")
  const report = await recoverFactoryRun(h.root, "4")
  expect(report).toContain(`Recovered ${SLUG} at ${h.published}`)
  expect(report).toContain(`; created plan/${SLUG} at ${saved.base} for ${h.path}; backup:`)
  expect(await gitOk(h.path, ["branch", "--show-current"])).toBe(`plan/${SLUG}\n`)
  await gitOk(h.path, ["merge-base", "--is-ancestor", saved.base, "HEAD"])
  await gitOk(h.path, ["merge-base", "--is-ancestor", h.published, "HEAD"])
  expect(await revParse(h.path, "HEAD^{tree}")).toBe(await revParse(h.root, "HEAD^{tree}"))
  await verifyFactoryRunRecovery(h.root, SLUG)
})

test("a missing integration checkout whose plan branch is checked out elsewhere is refused", async () => {
  const h = await fixture()
  await gitOk(h.root, ["worktree", "remove", "--force", h.path])
  const elsewhere = join(slugDir(h.root, SLUG), "elsewhere")
  await gitOk(h.root, ["worktree", "add", "-q", elsewhere, `plan/${SLUG}`])
  await expect(recoverFactoryRun(h.root, "4")).rejects.toThrow(
    `refused: owned branch plan/${SLUG} is checked out outside its factory checkout`,
  )
  expect(await Bun.file(h.path).exists()).toBe(false)
})

test.each([
  ["unparseable YAML", "---\nstatus: [done\n---\n# B\n"],
  ["a non-mapping header", "---\n- status: done\n---\n# B\n"],
  ["an unknown status", "---\nstatus: landed\n---\n# B\n"],
])(
  "a task record with %s on the integration branch carries no landing evidence",
  async (_kind, text) => {
    const h = await fixture()
    await writeFile(join(h.path, REL, "tasks/0102-b.md"), text)
    await commitAll(h.path, "chore: fixture")
    await gitOk(h.root, ["worktree", "remove", "--force", h.taskPath])
    await gitOk(h.root, ["branch", "-D", `makina/${SLUG}/b`])
    expect(await recoverFactoryRun(h.root, "4")).toContain("Recovered")
    await verifyFactoryRunRecovery(h.root, SLUG)
  },
)

test("stdin-fed Git survives early exits and reports Git's own diagnostics", async () => {
  const { root, base } = await seed()
  const input = "x".repeat(LARGE_INPUT_BYTES)
  const missing = "0".repeat(SHA1_HEX_LENGTH)
  expect(await gitOkWithInput(root, ["rev-parse", "HEAD"], input)).toBe(base)
  await expect(gitOkWithInput(root, ["cat-file", "-t", missing], input)).rejects.toThrow(
    `git cat-file -t ${missing} failed in ${root}:`,
  )
  const blob = new Bun.CryptoHasher("sha1").update("blob 3\0abc").digest("hex")
  expect(await gitOkWithInput(root, ["hash-object", "--stdin"], "abc")).toBe(blob)
})
