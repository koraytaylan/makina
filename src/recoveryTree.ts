/** Builds a recovered checkout tree: approved plan records refreshed, the base merged in and the run notes kept. */

import type { Checkpoint } from "./checkpointTypes.ts"
import { gitOk, gitOkWithInput } from "./git.ts"
import { resolveRevision, revParse } from "./gitRepository.ts"
import {
  commitTree,
  mergeTree,
  showIfPresent,
  type TreeEntry,
  treeEntries,
  writeBlob,
} from "./gitTree.ts"
import { landedTaskUpdates, withFrontmatter } from "./planFrontmatter.ts"
import {
  PLAN_STATUS_DOCUMENT,
  planRecordDir,
  TASK_PACKETS_DIRECTORY,
  taskPacketName,
  taskPacketRelPath,
} from "./planPaths.ts"
import { planRecordIntegrityIssues } from "./planRecord.ts"
import { repairedPlanDocument } from "./planRecordRepair.ts"
import { forEachSequentially } from "./sequential.ts"
import type { Plan } from "./types.ts"

/** Checkout-independent approved inputs shared by every recovered checkout tree. */
interface RecoveryContext {
  /** Path components of this plan's record directory. */
  recordPath: string[]
  /** Tree of the approved record directory. */
  records: string
  /** Approved STATUS.md text before preserving a checkout's run notes. */
  status: string
  /** Approved done-task packet blobs carrying host landing evidence, keyed by file name. */
  completed: Map<string, string>
}

interface TreeEdit {
  type: "blob" | "tree"
  oid: string
}

const TREE_MODE = "040000"
const BLOB_MODE = "100644"
const EXECUTABLE_BLOB_MODE = "100755"

/**
 * How the published plan record at `base` differs from the published record the run's in-run
 * amendments were made on: the record at the run's saved base, which no recovery moves while the
 * published record differs from it. The amendment's own parent is that record only for a run's
 * first amendment, since a later one is committed on the earlier ones, so it stands in only when
 * a history rewrite deleted the saved base.
 */
async function amendmentDrift(
  root: string,
  checkpoint: Pick<Checkpoint, "planDir">,
  revisions: { approved: string; saved: string },
  base: string,
): Promise<string[]> {
  const { approved, saved } = revisions
  let amendedFrom = saved
  if ((await resolveRevision(root, `${saved}^{commit}`)) === undefined) {
    amendedFrom = `${approved}^`
  }
  return planRecordIntegrityIssues(root, checkpoint.planDir, base, amendedFrom)
}

/**
 * Refuse a recovery onto `base` when the published plan record there is not the one the run's
 * in-run amendment `approved` stands on: refreshing records from the amendment would silently
 * drop whatever changed the published record.
 * @throws {Error} A `refused:` error naming every drifted record path.
 */
async function assertNoAmendmentDrift(
  root: string,
  checkpoint: Pick<Checkpoint, "planDir">,
  revisions: { approved: string; saved: string },
  base: string,
): Promise<void> {
  const drift = await amendmentDrift(root, checkpoint, revisions, base)
  if (drift.length > 0) {
    throw new Error(
      `refused: published plan record changed after the approved amendment; reconcile it before recovery: ${drift.join("; ")}`,
    )
  }
}

/**
 * Gather the approved inputs once per recovery; only merging and run notes depend on a checkout.
 * `adopted` holds verified crash-window landings recorded alongside the checkpoint's own completions.
 */
async function recoveryContext(
  root: string,
  plan: Plan,
  checkpoint: Checkpoint,
  options: { base: string; adopted?: ReadonlyMap<string, string> },
): Promise<RecoveryContext> {
  const { base, adopted = new Map<string, string>() } = options
  // Recovery always refreshes records from the current published base unless an
  // authorized amendment supplies a later approved revision.
  const approved = checkpoint.planApproved ?? base
  if (checkpoint.planApproved) {
    await assertNoAmendmentDrift(
      root,
      checkpoint,
      { approved: checkpoint.planApproved, saved: checkpoint.base },
      base,
    )
  }
  const directory = planRecordDir(plan.slug)
  const recordPath = directory.split("/")
  const completed = new Map<string, string>()
  const landed = plan.tasks.filter(
    (task) => adopted.has(task.id) || checkpoint.tasks[task.id]?.stage === "done",
  )
  await forEachSequentially(landed, async (task) => {
    const text = await gitOk(root, [
      "show",
      `${approved}:${directory}/${taskPacketRelPath(task.file)}`,
    ])
    const landingOid = adopted.get(task.id) ?? checkpoint.tasks[task.id]?.landingOid
    // A done task without its landing commit cannot be recorded as landed; never write a guessed OID.
    if (!landingOid) {
      throw new Error(`cannot recover task ${task.id}: missing landing OID`)
    }
    const document = withFrontmatter(text, landedTaskUpdates(landingOid))
    completed.set(taskPacketName(task.file), await writeBlob(root, document))
  })
  return {
    recordPath,
    records: await revParse(root, `${approved}:${directory}`),
    status: await gitOk(root, ["show", `${approved}:${directory}/${PLAN_STATUS_DOCUMENT}`]),
    completed,
  }
}

/**
 * Merge `base` into the record-aligned `parent` without touching any checkout.
 * @throws {Error} A `refused:` error naming the conflicted paths and the preserved
 *   work they belong to, or the generic Git failure for any other nonzero exit.
 */
async function mergedRecoveryTree(
  root: string,
  parent: string,
  base: string,
  label: string,
): Promise<string> {
  const { code, tree, conflicts } = await mergeTree(root, parent, base)
  if (code === 0) {
    return tree
  }
  throw new Error(
    `refused: saved base ${base} conflicts with preserved work in ${label}: ${conflicts.join(", ") || "(unnamed paths)"}; resolve the conflict between that work and the base before repairing`,
  )
}

/**
 * Refresh this plan's records, then merge base changes without landing preserved task work.
 * `source.label` names the preserved work in a conflict refusal.
 */
async function recoveryTree(
  root: string,
  source: { head: string; label: string },
  base: string,
  context: RecoveryContext,
): Promise<string> {
  const { head, label } = source
  const { recordPath } = context
  const recordName = recordPath.at(-1)
  if (recordName === undefined) {
    throw new Error("plan record path is empty")
  }
  const aligned = await editTree(
    root,
    await revParse(root, `${head}^{tree}`),
    recordPath.slice(0, -1),
    new Map([[recordName, { type: "tree", oid: context.records }]]),
  )
  const parent = await commitTree(root, aligned, [head], "fix(factory): refresh recovery records")
  const merged = await mergedRecoveryTree(root, parent, base, label)
  const notes = await runNotesBlob(root, head, context)
  const tree = await editTree(
    root,
    merged,
    recordPath,
    new Map([[PLAN_STATUS_DOCUMENT, { type: "blob", oid: notes }]]),
  )
  if (context.completed.size === 0) {
    return tree
  }
  const done = new Map(
    [...context.completed].map(([name, oid]): [string, TreeEdit] => [name, { type: "blob", oid }]),
  )
  return editTree(root, tree, [...recordPath, TASK_PACKETS_DIRECTORY], done)
}

/** Keep the checkout's own factory run notes on top of the approved STATUS.md. */
async function runNotesBlob(root: string, head: string, context: RecoveryContext): Promise<string> {
  const file = [...context.recordPath, PLAN_STATUS_DOCUMENT].join("/")
  const current = await showIfPresent(root, head, file)
  const text = repairedPlanDocument(file, context.status, current, context.recordPath.join("/"))
  return writeBlob(root, text)
}

/**
 * Apply `edits` to the directory at `path` inside `tree`, rebuilding each parent.
 * Missing directories are created (a deleted record is restored), but an
 * existing non-tree path component or an unsafe entry mode is refused.
 */
async function editTree(
  root: string,
  tree: string | undefined,
  path: string[],
  edits: Map<string, TreeEdit>,
): Promise<string> {
  let choice3: TreeEntry[]
  if (tree) {
    choice3 = await treeEntries(root, tree)
  } else {
    choice3 = []
  }
  const entries = choice3
  if (path.length === 0) {
    return writeTree(root, applyTreeEdits(entries, edits))
  }
  const [name, ...rest] = path as [string, ...string[]]
  const existing = entries.find((entry) => entry.path === name)
  if (existing && existing.mode !== TREE_MODE) {
    throw new Error(`refused: plan record path is not a tree: ${name}`)
  }
  const oid = await editTree(root, existing?.oid, rest, edits)
  return writeTree(root, applyTreeEdits(entries, new Map([[name, { type: "tree", oid }]])))
}

/** The entry an edit names, located by the caller's index into the same listing. */
function locatedEntry(entries: TreeEntry[], index: number, name: string): TreeEntry {
  const entry = entries[index]
  if (entry === undefined) {
    throw new Error(`plan record path has no existing entry: ${name}`)
  }
  return entry
}

function applyTreeEdits(entries: TreeEntry[], edits: Map<string, TreeEdit>): TreeEntry[] {
  const result = [...entries]
  for (const [name, edit] of edits) {
    const index = result.findIndex((candidate) => candidate.path === name)
    if (index < 0) {
      let choice4: "040000" | "100644"
      if (edit.type === "tree") {
        choice4 = TREE_MODE
      } else {
        choice4 = BLOB_MODE
      }
      result.push({ mode: choice4, ...edit, path: name })
    } else {
      const entry = locatedEntry(result, index, name)
      if (edit.type === "tree" && entry.mode !== TREE_MODE) {
        throw new Error(`refused: plan record path is not a tree: ${name}`)
      }
      if (edit.type === "blob" && entry.mode !== BLOB_MODE && entry.mode !== EXECUTABLE_BLOB_MODE) {
        throw new Error(`refused: plan record path has an unsafe mode: ${name}`)
      }
      result[index] = { ...entry, oid: edit.oid }
    }
  }
  return result
}

/** `git mktree` sorts entries itself, so appended entries need no ordering. */
function writeTree(root: string, entries: TreeEntry[]): Promise<string> {
  const input = entries.map((entry) => `${entry.mode} ${entry.type} ${entry.oid}\t${entry.path}\0`)
  return gitOkWithInput(root, ["mktree", "-z"], input.join(""))
}

export { amendmentDrift, assertNoAmendmentDrift, recoveryContext, recoveryTree }
