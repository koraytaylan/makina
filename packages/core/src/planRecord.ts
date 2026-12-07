/** Host-owned plan-record guard: restore and verify the plan documents a run must not rewrite. */

import type { Checkpoint } from "./checkpointTypes.ts"
import { gitOk } from "./git.ts"
import { revParse } from "./gitRepository.ts"
import { treeEntries } from "./gitTree.ts"
import { PLAN_DOCUMENTS, planRecordRelPath, taskPacketRelPath } from "./planPaths.ts"
import { documentKind, maskPlanDocument, progressDocument } from "./planRecordDocuments.ts"
import { statusRecordPreserved } from "./planRecordRepair.ts"
import { forEachSequentially } from "./sequential.ts"
import type { Plan, Task } from "./types.ts"

/** The latest authorized plan revision; runs without an amendment use the saved base. */
function approvedPlanRef(checkpoint: Pick<Checkpoint, "base" | "planApproved">): string {
  return checkpoint.planApproved ?? checkpoint.base
}

/**
 * Restore a plan directory in `cwd` to exactly its state at `ref` (default
 * HEAD): every plan document `ref` records is restored in the worktree and
 * index, and tracked, staged, untracked or ignored paths under it that `ref`
 * lacks are removed — ignored ones too, so a self-ignoring nested `.gitignore`
 * cannot shelter a forged record such as AUTHORIZATION.md from the restore or
 * from dirty checks. The factory owns the plan record, so an agent turn — which
 * may edit files through the editor or through the shell, where permission
 * rules cannot reach — may never leave it changed. Called before every host
 * commit that follows an agent turn, and before landing.
 */
async function restorePlanRecord(cwd: string, planRelPath: string, ref = "HEAD"): Promise<void> {
  // Overlay checkout would keep index entries absent from `ref`; no-overlay mode removes them.
  await gitOk(cwd, ["checkout", "--no-overlay", ref, "--", planRelPath])
  // `-x`: plan records never hold legitimate ignored output, so ignored paths are removed as well.
  await gitOk(cwd, ["clean", "-fdxq", "--", planRelPath])
}

/** Git tree identity, including mode: ancillary plan artifacts need not be UTF-8 text. */
interface PlanRecordEntry {
  mode: string
  oid: string
}

/** Enumerate literal paths and blob identities without Git's display quoting or line splitting. */
async function planRecordEntries(
  repo: string,
  ref: string,
  planRelPath: string,
): Promise<Map<string, PlanRecordEntry>> {
  const entries = await treeEntries(repo, ref, { recursive: true, paths: [planRelPath] })
  return new Map(
    entries.map(({ mode, type, oid, path }) => {
      if (type !== "blob") {
        throw new Error(`unreadable plan record entry at ${ref}: ${path}`)
      }
      return [path, { mode, oid }]
    }),
  )
}

/**
 * Prove that HEAD commits every plan document a run requires (PLAN.md,
 * ARCHITECTURE.md, STATUS.md and each task packet). The record's
 * repository-relative path comes from the shared canonical containment rule,
 * so a symlinked spelling of the checkout still names the same record.
 * @throws {Error} When the plan directory is not inside the checkout, or a
 *   required document is not committed at HEAD.
 */
async function verifyPlanRecordReadiness(
  root: string,
  plan: Pick<Plan, "dir"> & { tasks: readonly Pick<Task, "file">[] },
): Promise<void> {
  const relPath = await planRecordRelPath(root, plan)
  const base = await revParse(root, "HEAD")
  const files = await planRecordEntries(root, base, relPath)
  const required = [...PLAN_DOCUMENTS, ...plan.tasks.map((task) => taskPacketRelPath(task.file))]
  for (const path of required) {
    if (!files.has(`${relPath}/${path}`)) {
      throw new Error(`approved plan document is not committed: ${relPath}/${path}`)
    }
  }
}

/** {@link planRecordChanges}, each worded as `<path>: <issue>`. */
async function planRecordIntegrityIssues(
  repo: string,
  planRelPath: string,
  approvedRef: string,
  currentRef: string,
): Promise<string[]> {
  const changes = await planRecordChanges(repo, planRelPath, approvedRef, currentRef)
  return changes.map(({ path, issue }) => `${path}: ${issue}`)
}

/** One plan-record path that changed between two revisions, and how. */
interface PlanRecordChange {
  path: string
  issue: string
}

/**
 * Compare a plan directory's record between the approved revision and the run's
 * current revision, returning one change per path the factory did not change
 * itself. The only host-owned edits are the `status` frontmatter field (PLAN.md,
 * STATUS.md, and each task packet), a task packet's `merged_as`, and run notes
 * appended to the end of STATUS.md's Factory runs section; every other
 * difference — an altered Step, a rewritten Done when, a line moved across the
 * frontmatter boundary, a deleted or added packet — requires repair and fresh
 * verification before landing.
 */
async function planRecordChanges(
  repo: string,
  planRelPath: string,
  approvedRef: string,
  currentRef: string,
): Promise<PlanRecordChange[]> {
  // The same revision lists the same record, so it is read once.
  const approvedRead = planRecordEntries(repo, approvedRef, planRelPath)
  let currentRead = approvedRead
  if (currentRef !== approvedRef) {
    currentRead = planRecordEntries(repo, currentRef, planRelPath)
  }
  const [approved, current] = await Promise.all([approvedRead, currentRead])
  const issues: PlanRecordChange[] = []
  for (const path of approved.keys()) {
    if (!current.has(path)) {
      issues.push({ path, issue: "deleted from the plan record" })
    }
  }
  for (const path of current.keys()) {
    if (!approved.has(path)) {
      issues.push({ path, issue: "added to the plan record" })
    }
  }
  // Tree identities avoid spawning two Git processes per unchanged file; changed
  // progress documents are read serially so large plans cannot exhaust process slots.
  await forEachSequentially(approved, async ([path, before]) => {
    const after = current.get(path)
    if (!after) {
      return
    }
    if (before.mode !== after.mode) {
      issues.push({ path, issue: "changed plan record file mode" })
      return
    }
    if (before.oid === after.oid) {
      return
    }
    if (!progressDocument(path, planRelPath)) {
      issues.push({ path, issue: BEYOND_STATUS_FIELDS })
      return
    }
    const approvedText = await gitOk(repo, ["show", `${approvedRef}:${path}`])
    const currentText = await gitOk(repo, ["show", `${currentRef}:${path}`])
    const kind = documentKind(path, planRelPath)
    let preserved: boolean
    if (kind === "status") {
      preserved = statusRecordPreserved(approvedText, currentText)
    } else {
      preserved = maskPlanDocument(kind, approvedText) === maskPlanDocument(kind, currentText)
    }
    if (!preserved) {
      issues.push({ path, issue: BEYOND_STATUS_FIELDS })
    }
  })
  return issues
}

const BEYOND_STATUS_FIELDS = "changed beyond the factory's status fields"

export type { PlanRecordEntry }
export {
  approvedPlanRef,
  planRecordChanges,
  planRecordEntries,
  planRecordIntegrityIssues,
  restorePlanRecord,
  verifyPlanRecordReadiness,
}
