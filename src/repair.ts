import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { parse as parseYaml } from "yaml"
import { git, gitOk, revParse } from "./git.ts"
import { frontmatterHeaderPattern } from "./patterns.ts"
import { withFrontmatter } from "./plan.ts"
import { planRecordFiles, planRecordIntegrityIssues, repairedPlanDocument } from "./planRecord.ts"
import type { Checkpoint, Plan } from "./types.ts"

/** A scoped factory repair; no completion roll-up is written before integration acceptance. */
export interface RunPlanRepair {
  changes: string[]
  commit?: string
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
  if (text !== recovered) {
    await gitOk(worktree, ["merge-base", "--is-ancestor", progress.landingOid, head])
  }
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
  checkpoint: Pick<Checkpoint, "base" | "tasks">,
): Promise<RunPlanRepair> {
  const head = await revParse(worktree, "HEAD")
  const files = await planRecordFiles(worktree, checkpoint.base, plan.relPath)
  if (files.length === 0) throw new Error(`approved plan record is unavailable: ${plan.relPath}`)
  const currentFiles = await planRecordFiles(worktree, head, plan.relPath)
  const documents = await Promise.all(
    files.map(async (path) => {
      const approved = await gitOk(worktree, ["show", `${checkpoint.base}:${path}`])
      const current = await git(worktree, ["show", `${head}:${path}`])
      const rebuilt = repairedPlanDocument(
        path,
        approved,
        current.code === 0 ? current.stdout : undefined,
      )
      const text = await recoveredTaskProgress({
        worktree,
        path,
        approved,
        text: rebuilt,
        checkpoint,
        head,
      })
      return {
        path,
        text,
        changed: text !== (await readFile(join(worktree, path), "utf8").catch(() => undefined)),
      }
    }),
  )
  const dirty = await gitOk(worktree, ["status", "--porcelain", "--", plan.relPath])
  const changes = [
    ...currentFiles.filter((path) => !files.includes(path)),
    ...documents.filter((doc) => doc.changed).map((doc) => doc.path),
  ]
  if (dirty.trim() !== "") changes.push("uncommitted plan-record edits")
  if (changes.length === 0) return { changes }

  await gitOk(worktree, [
    "restore",
    `--source=${checkpoint.base}`,
    "--staged",
    "--worktree",
    "--",
    plan.relPath,
  ])
  await gitOk(worktree, ["clean", "-fdq", "--", plan.relPath])
  await Promise.all(documents.map((doc) => writeFile(join(worktree, doc.path), doc.text)))
  const commit = await commitRunPlanRepair(worktree, plan)
  const remaining = await planRecordIntegrityIssues(worktree, plan.relPath, checkpoint.base, "HEAD")
  if (remaining.length > 0)
    throw new Error(`plan-record repair did not close: ${remaining.join("; ")}`)
  return { changes, commit }
}
