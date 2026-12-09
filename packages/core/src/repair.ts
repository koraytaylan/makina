import { writeFile } from "node:fs/promises"
import { basename, join } from "node:path"
import type { Checkpoint } from "./checkpointTypes.ts"
import { errorMessage } from "./errorMessage.ts"
import { gitOk } from "./git.ts"
import { branchHead, isAncestor, revParse } from "./gitRepository.ts"
import { hasStagedChanges } from "./gitStatus.ts"
import { showIfPresent } from "./gitTree.ts"
import { planRecordsDirty } from "./integrationEdits.ts"
import { landedTaskUpdates, readFrontmatter, withFrontmatter } from "./planFrontmatter.ts"
import { taskPacketRelPath } from "./planPaths.ts"
import {
  approvedPlanRef,
  planRecordEntries,
  planRecordIntegrityIssues,
  restorePlanRecord,
} from "./planRecord.ts"
import { progressDocument, taskPacketDocument } from "./planRecordDocuments.ts"
import { repairedPlanDocument } from "./planRecordRepair.ts"
import { normalizeTaskStatus, packetFilenameId } from "./planStatus.ts"
import { forEachSequentially } from "./sequential.ts"
import { readRecordText } from "./status.ts"
import type { Plan, Task } from "./types.ts"

/** A scoped factory repair; no completion roll-up is written before integration acceptance. */
interface RunPlanRepair {
  changes: string[]
  commit?: string
}

interface RepairDocument {
  path: string
  text: string
  changed: boolean
}

/** Read the same record preparation used at startup without creating a run or changing a checkout. */
async function inspectRunPlanRecord(
  worktree: string,
  plan: Pick<Plan, "relPath" | "slug">,
  checkpoint: Pick<Checkpoint, "base" | "planApproved" | "tasks">,
): Promise<{ changes: string[]; documents: RepairDocument[] }> {
  const head = await revParse(worktree, "HEAD")
  const approved = approvedPlanRef(checkpoint)
  const files = await planRecordEntries(worktree, approved, plan.relPath)
  if (files.size === 0) {
    throw new Error(`approved plan record is unavailable: ${plan.relPath}`)
  }
  let currentFiles = files
  if (head !== approved) {
    currentFiles = await planRecordEntries(worktree, head, plan.relPath)
  }
  const documents: RepairDocument[] = []
  const done = new Set(
    Object.entries(checkpoint.tasks)
      .filter(([, task]) => task.stage === "done")
      .map(([id]) => id),
  )
  await forEachSequentially(files, async ([path, entry]) => {
    if (!progressDocument(path, plan.relPath)) {
      return
    }
    const current = currentFiles.get(path)
    let id: string | undefined
    if (taskPacketDocument(path, plan.relPath)) {
      id = packetFilenameId(basename(path))
    } else {
      id = undefined
    }
    const recover = id !== undefined && done.has(id)
    if (entry.oid === current?.oid && !recover) {
      return
    }
    const approvedText = await gitOk(worktree, ["show", `${approved}:${path}`])
    let choice: string | undefined
    if (current) {
      choice = await gitOk(worktree, ["show", `${head}:${path}`])
    } else {
      choice = undefined
    }
    const text = await recoveredTaskProgress({
      worktree,
      path,
      planRelPath: plan.relPath,
      approved: approvedText,
      text: repairedPlanDocument(path, approvedText, choice, plan.relPath),
      checkpoint,
      head,
    })
    const working = await readRecordText(join(worktree, path))
    documents.push({ path, text, changed: text !== working })
  })
  const changes = await planRecordIntegrityIssues(worktree, plan.relPath, approved, head)
  changes.push(...documents.filter((doc) => doc.changed).map((doc) => doc.path))
  if (await planRecordsDirty(worktree, plan.relPath)) {
    changes.push("uncommitted plan-record edits")
  }
  return { changes: [...new Set(changes)], documents }
}

/**
 * Read an approved task packet's id, refusing a packet whose frontmatter is
 * missing, unparsable, not a mapping, or lacks a string id.
 * @throws {Error} When the approved packet does not name its task.
 */
function approvedTaskId(path: string, approved: string): string {
  let id: unknown
  try {
    id = readFrontmatter(approved)?.meta.id
  } catch (error) {
    throw new Error(`cannot repair task record ${path}: ${errorMessage(error)}`, { cause: error })
  }
  if (typeof id !== "string" || id === "") {
    throw new Error(`cannot repair task record ${path}: approved packet has no task id`)
  }
  return id
}

/**
 * The normalized `status` and the raw `merged_as` value a task packet claims; the
 * raw value is kept so a malformed claim is neither hidden nor equated with another.
 * @throws {Error} When the packet's frontmatter is unparsable, so no claim is hidden.
 */
function taskClaim(text: string): { status?: string; mergedAs?: unknown } {
  const meta = readFrontmatter(text)?.meta ?? {}
  return { status: normalizeTaskStatus(meta.status), mergedAs: meta.merged_as }
}

/** Which host operation is judging a committed landing, so its refusal names that operation. */
type LandingJudge = "repair" | "recover"

/**
 * Judge a committed `done` record that the checkpoint does not confirm, as in the
 * crash window between a task's landing commit and its checkpoint save. `text` is
 * the record as the host projects it from the approved packet ({@link repairedPlanDocument}),
 * so unreadable progress carries no claim. A claim carried unchanged from the
 * approved revision is approved content, not run progress. A new claim is
 * verified only when its `merged_as` is the full OID of the task's saved branch
 * head (the revision the landing merged, which survives until after the
 * checkpoint records it) and that commit is reachable from `head`.
 * @returns The verified landing OID, or `undefined` when the record makes no new done claim.
 * @throws {Error} When the committed completion has no verifiable landing.
 */
async function verifiedCommittedLanding(options: {
  worktree: string
  id: string
  approved: string
  text: string
  head: string
  /** The task's saved branch; absent when the checkpoint never started the task. */
  branch: string | undefined
  judge: LandingJudge
}): Promise<string | undefined> {
  const { worktree, id, approved, text, head, branch, judge } = options
  const claim = taskClaim(text)
  if (claim.status !== "done") {
    return undefined
  }
  const original = taskClaim(approved)
  if (original.status === "done" && Object.is(original.mergedAs, claim.mergedAs)) {
    return undefined
  }
  if (
    claim.mergedAs !== undefined &&
    claim.mergedAs !== null &&
    typeof claim.mergedAs !== "string"
  ) {
    throw new Error(
      `cannot ${judge} task ${id}: committed done record merged_as must be a quoted string (landing commit OID)`,
    )
  }
  const oid = claim.mergedAs ?? ""
  // A missing or non-commit branch leaves no tip, so the claim fails the refusal below.
  let tip: string | undefined
  if (branch) {
    tip = await branchHead(worktree, branch).catch(() => undefined)
  } else {
    tip = undefined
  }
  // The branch head is a full commit OID, so equality also refuses abbreviated or symbolic names.
  if (oid === "" || tip !== oid || !(await isAncestor(worktree, oid, head))) {
    let choice2: string
    if (oid === "") {
      choice2 = "(empty)"
    } else {
      choice2 = oid
    }
    throw new Error(
      `cannot ${judge} task ${id}: committed done record has unverified landing OID ${choice2}; it must be the head of the task branch ${branch || "(none saved)"} and reachable from ${head}`,
    )
  }
  return oid
}

/**
 * The verified landing a task's committed packet at `head` claims beyond its
 * approved revision, as {@link verifiedCommittedLanding} judges the host's
 * projection of that packet; shared by factory resume and stopped-run recovery
 * so both judge the crash window identically.
 * @param options.planDir The plan directory the packet lives under at `head`.
 * @returns The verified landing OID, or `undefined` when the packet is absent at
 * `head` or makes no new done claim.
 * @throws {Error} When the claimed landing cannot be verified.
 */
async function committedTaskLanding(
  options: {
    worktree: string
    checkpoint: Pick<Checkpoint, "base" | "planApproved" | "tasks">
    planDir: string
    head: string
    judge: LandingJudge
  },
  task: Pick<Task, "id" | "file">,
): Promise<string | undefined> {
  const { worktree, checkpoint, planDir, head, judge } = options
  const path = `${planDir}/${taskPacketRelPath(task.file)}`
  const current = await showIfPresent(worktree, head, path)
  if (current === undefined) {
    return undefined
  }
  const approved = await gitOk(worktree, ["show", `${approvedPlanRef(checkpoint)}:${path}`])
  return verifiedCommittedLanding({
    worktree,
    id: task.id,
    approved,
    text: repairedPlanDocument(path, approved, current, planDir),
    head,
    branch: checkpoint.tasks[task.id]?.branch,
    judge,
  })
}

async function recoveredTaskProgress(options: {
  worktree: string
  path: string
  planRelPath: string
  approved: string
  text: string
  checkpoint: Pick<Checkpoint, "base" | "tasks">
  head: string
}): Promise<string> {
  const { worktree, path, planRelPath, approved, text, checkpoint, head } = options
  if (!taskPacketDocument(path, planRelPath)) {
    return text
  }
  const id = approvedTaskId(path, approved)
  const progress = checkpoint.tasks[id]
  if (progress?.stage !== "done") {
    await verifiedCommittedLanding({
      worktree,
      id,
      approved,
      text,
      head,
      branch: progress?.branch,
      judge: "repair",
    })
    return text
  }
  if (!progress.landingOid) {
    throw new Error(`cannot repair task ${id}: missing landing OID`)
  }
  const recovered = withFrontmatter(text, landedTaskUpdates(progress.landingOid))
  if (!(await isAncestor(worktree, progress.landingOid, head))) {
    throw new Error(
      `cannot repair task ${id}: landing ${progress.landingOid} is not reachable from ${head}`,
    )
  }
  return recovered
}

/** The subject of the commit that repairs the record of the plan `slug`. */
function planRepairSubject(slug: string): string {
  return `fix(plan): repair ${slug} record`
}

async function commitRunPlanRepair(
  worktree: string,
  plan: Pick<Plan, "relPath" | "slug">,
): Promise<string | undefined> {
  await gitOk(worktree, ["add", "-A", "--", plan.relPath])
  if (!(await hasStagedChanges(worktree, plan.relPath))) {
    return undefined
  }
  await gitOk(worktree, [
    "commit",
    "--only",
    "-m",
    planRepairSubject(plan.slug),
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
async function repairRunPlanRecord(
  worktree: string,
  plan: Pick<Plan, "relPath" | "slug">,
  checkpoint: Pick<Checkpoint, "base" | "planApproved" | "tasks">,
): Promise<RunPlanRepair> {
  const { changes, documents } = await inspectRunPlanRecord(worktree, plan, checkpoint)
  if (changes.length === 0) {
    return { changes }
  }

  const approved = approvedPlanRef(checkpoint)
  await restorePlanRecord(worktree, plan.relPath, approved)
  await Promise.all(documents.map((doc) => writeFile(join(worktree, doc.path), doc.text)))
  const commit = await commitRunPlanRepair(worktree, plan)
  const remaining = await planRecordIntegrityIssues(worktree, plan.relPath, approved, "HEAD")
  if (remaining.length > 0) {
    throw new Error(`plan-record repair did not close: ${remaining.join("; ")}`)
  }
  return { changes, commit }
}

export { committedTaskLanding, inspectRunPlanRecord, planRepairSubject, repairRunPlanRecord }
