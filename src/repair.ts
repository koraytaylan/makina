import { readFile, writeFile } from "node:fs/promises"
import { join, relative } from "node:path"
import { parse as parseYaml } from "yaml"
import { git, gitOk, revParse } from "./git.ts"
import { frontmatterHeaderPattern } from "./patterns.ts"
import { withFrontmatter } from "./plan.ts"
import {
  approvedPlanRef,
  planRecordEntries,
  planRecordIntegrityIssues,
  progressDocument,
  repairedPlanDocument,
} from "./planRecord.ts"
import type { Checkpoint, Plan } from "./types.ts"

/** A scoped factory repair; no completion roll-up is written before integration acceptance. */
export interface RunPlanRepair {
  changes: string[]
  commit?: string
}

/** `git merge-base --is-ancestor` reports a definite "not an ancestor" with this exit code. */
const NOT_ANCESTOR_EXIT_CODE = 1

/**
 * Test Git ancestry without hiding failures: exit 0 is true, exit 1 is false,
 * and any other exit (for example a missing or invalid object) throws with
 * Git's diagnostics so callers still fail closed.
 * @throws {Error} When Git cannot decide ancestry.
 */
export async function isAncestor(
  cwd: string,
  ancestor: string,
  descendant: string,
): Promise<boolean> {
  const args = ["merge-base", "--is-ancestor", ancestor, descendant]
  const result = await git(cwd, args)
  if (result.code === 0) return true
  if (result.code === NOT_ANCESTOR_EXIT_CODE) return false
  throw new Error(
    `git ${args.join(" ")} failed in ${cwd}: ${result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`}`,
  )
}

interface RepairDocument {
  path: string
  text: string
  changed: boolean
}

/** Read the same record preparation used at startup without creating a run or changing a checkout. */
export async function inspectRunPlanRecord(
  worktree: string,
  plan: Pick<Plan, "relPath" | "slug">,
  checkpoint: Pick<Checkpoint, "base" | "planApproved" | "tasks">,
): Promise<{ changes: string[]; documents: RepairDocument[] }> {
  const head = await revParse(worktree, "HEAD")
  const approved = approvedPlanRef(checkpoint)
  const files = await planRecordEntries(worktree, approved, plan.relPath)
  if (files.size === 0) throw new Error(`approved plan record is unavailable: ${plan.relPath}`)
  const currentFiles = await planRecordEntries(worktree, head, plan.relPath)
  const documents: RepairDocument[] = []
  const done = Object.entries(checkpoint.tasks).filter(([, task]) => task.stage === "done")
  await [...files].reduce(async (previous, [path, entry]) => {
    await previous
    if (!progressDocument(path, plan.relPath)) return
    const current = currentFiles.get(path)
    const recover = done.some(([id]) => path.endsWith(`-${id}.md`))
    if (entry.oid === current?.oid && !recover) return
    const approvedText = await gitOk(worktree, ["show", `${approved}:${path}`])
    const text = await recoveredTaskProgress({
      worktree,
      path,
      approved: approvedText,
      text: repairedPlanDocument(
        path,
        approvedText,
        current ? await gitOk(worktree, ["show", `${head}:${path}`]) : undefined,
      ),
      checkpoint,
      head,
    })
    const working = await readFile(join(worktree, path), "utf8").catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error
      },
    )
    documents.push({ path, text, changed: text !== working })
  }, Promise.resolve())
  const dirty = await gitOk(worktree, ["status", "--porcelain", "--", plan.relPath])
  const changes = await planRecordIntegrityIssues(worktree, plan.relPath, approved, head)
  changes.push(...[...currentFiles.keys()].filter((path) => !files.has(path)))
  changes.push(...documents.filter((doc) => doc.changed).map((doc) => doc.path))
  if (dirty.trim() !== "") changes.push("uncommitted plan-record edits")
  return { changes: [...new Set(changes)], documents }
}

/** Prove that the committed baseline supplies every document startup will restore and inspect. */
export async function verifyPlanRecordReadiness(root: string, plan: Plan): Promise<void> {
  const relPath = relative(root, plan.dir)
  const base = await revParse(root, "HEAD")
  const files = await planRecordEntries(root, base, relPath)
  const required = [
    "PLAN.md",
    "ARCHITECTURE.md",
    "STATUS.md",
    ...plan.tasks.map((task) => `tasks/${task.file}.md`),
  ]
  for (const path of required) {
    if (!files.has(`${relPath}/${path}`)) {
      throw new Error(`approved plan document is not committed: ${relPath}/${path}`)
    }
  }
  await inspectRunPlanRecord(root, { ...plan, relPath }, { base, tasks: {} })
}

async function recoveredTaskProgress(options: {
  worktree: string
  path: string
  approved: string
  text: string
  checkpoint: Pick<Checkpoint, "base" | "tasks">
  head: string
}): Promise<string> {
  const { worktree, path, approved, text, checkpoint, head } = options
  if (!path.includes("/tasks/")) return text
  const match = frontmatterHeaderPattern.exec(approved)
  if (!match) return text
  const meta = parseYaml(match[1]) as { id: string }
  const progress = checkpoint.tasks[meta.id]
  if (progress?.stage !== "done") return text
  if (!progress.landingOid) {
    throw new Error(`cannot repair task ${meta.id}: missing landing OID`)
  }
  const recovered = withFrontmatter(text, {
    status: "done",
    merged_as: JSON.stringify(progress.landingOid),
  })
  if (!(await isAncestor(worktree, progress.landingOid, head)))
    throw new Error(
      `cannot repair task ${meta.id}: landing ${progress.landingOid} is not reachable from ${head}`,
    )
  return recovered
}

async function commitRunPlanRepair(
  worktree: string,
  plan: Pick<Plan, "relPath" | "slug">,
): Promise<string | undefined> {
  await gitOk(worktree, ["add", "-A", "--", plan.relPath])
  const changed = await gitOk(worktree, ["diff", "--cached", "--name-only", "--", plan.relPath])
  if (changed.trim() === "") return undefined
  await gitOk(worktree, [
    "commit",
    "--only",
    "-m",
    `fix(plan): repair ${plan.slug} record`,
    "--",
    plan.relPath,
  ])
  return revParse(worktree, "HEAD")
}

/**
 * Repair an owned plan worktree from its approved revision, preserving committed
 * progress and recovering deleted/reset done packets from the host checkpoint.
 * Only this plan is committed; implementation files and other plans are untouched.
 * One deterministic attempt is verified immediately, never retried in a loop.
 * @throws {Error} When approved content or landing evidence is unavailable, or repair fails verification.
 */
export async function repairRunPlanRecord(
  worktree: string,
  plan: Pick<Plan, "relPath" | "slug">,
  checkpoint: Pick<Checkpoint, "base" | "planApproved" | "tasks">,
): Promise<RunPlanRepair> {
  const { changes, documents } = await inspectRunPlanRecord(worktree, plan, checkpoint)
  if (changes.length === 0) return { changes }

  const approved = approvedPlanRef(checkpoint)
  await gitOk(worktree, [
    "restore",
    `--source=${approved}`,
    "--staged",
    "--worktree",
    "--",
    plan.relPath,
  ])
  await gitOk(worktree, ["clean", "-fdq", "--", plan.relPath])
  await Promise.all(documents.map((doc) => writeFile(join(worktree, doc.path), doc.text)))
  const commit = await commitRunPlanRepair(worktree, plan)
  const remaining = await planRecordIntegrityIssues(worktree, plan.relPath, approved, "HEAD")
  if (remaining.length > 0)
    throw new Error(`plan-record repair did not close: ${remaining.join("; ")}`)
  return { changes, commit }
}
