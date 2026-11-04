/** Host-owned plan-record guard: restore and verify the plan documents a run must not rewrite. */
import { gitOk } from "./git.ts"
import { revParse } from "./gitRepository.ts"
import { treeEntries } from "./gitTree.ts"
import { frontmatterHeaderPattern, lineBreakPattern } from "./patterns.ts"
import {
  type Frontmatter,
  frontmatterKeyPattern,
  readFrontmatter,
  withFrontmatterBlock,
} from "./planFrontmatter.ts"
import {
  PLAN_DOCUMENTS,
  PLAN_SCOPE_DOCUMENT,
  PLAN_STATUS_DOCUMENT,
  planRecordRelPath,
  TASK_PACKETS_DIRECTORY,
  taskPacketRelPath,
} from "./planPaths.ts"
import { normalizePlanStatus, normalizeTaskStatus } from "./planStatus.ts"
import { forEachSequentially } from "./sequential.ts"
import { documentLineEnding, factoryRunsSections } from "./status.ts"
import type { Checkpoint, Plan, Task } from "./types.ts"

/**
 * Each factory-owned key, matched in any YAML spelling with its whole multi-line
 * value exactly as `withFrontmatter` replaces it, so the mask drops exactly the
 * spans the host may rewrite.
 */
const STATUS_ENTRY = frontmatterKeyPattern("status", "gmu")
const MERGED_AS_ENTRY = frontmatterKeyPattern("merged_as", "gmu")
const TASK_FACTORY_ENTRIES = [STATUS_ENTRY, MERGED_AS_ENTRY]
const PLAN_FACTORY_ENTRIES = [STATUS_ENTRY]
/**
 * Stand-in for a dropped entry's lines: a NUL never appears in a Markdown
 * record, and each entry spans whole lines, so the stand-in is a line of its own.
 */
const DROPPED_ENTRY = "\u0000"
const BLANK_LINE = /^\s*$/u
// Text appended after existing content: nothing, or new lines rather than an extended last line.
const APPENDED_LINES = /^(?:$|\r?\n)/u
// A packet relative to its plan directory: only its direct `tasks/` children, as the loader reads.
const TASK_PACKET_RELATIVE = new RegExp(`^${TASK_PACKETS_DIRECTORY}/[^/]+\\.md$`, "u")
/**
 * Masked form of a document with no frontmatter left: a NUL never appears in a
 * Markdown record, so this cannot collide with a document's own delimiters.
 */
const NO_FRONTMATTER = "\u0000no-frontmatter\n"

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

/** Only host-owned Markdown progress documents are decoded or have fields masked. */
function progressDocument(path: string, planRelPath: string): boolean {
  return documentKind(path, planRelPath) !== "other"
}

/**
 * Whether a repository-relative path is one of this plan's task packets, a
 * direct `tasks/` child classified relative to the plan directory, so a plan
 * whose own path contains a `tasks/` segment never has its PLAN.md or
 * STATUS.md mistaken for a packet.
 */
function taskPacketDocument(path: string, planRelPath: string): boolean {
  return documentKind(path, planRelPath) === "task"
}

/** The role a plan-record path plays, decided by its location relative to the plan directory. */
type DocumentKind = "plan" | "status" | "task" | "other"

/** Plan-level progress documents, by their name inside the plan directory. */
const NAMED_KINDS = new Map<string, DocumentKind>([
  [PLAN_SCOPE_DOCUMENT, "plan"],
  [PLAN_STATUS_DOCUMENT, "status"],
])

/**
 * Classify a repository-relative plan-record path exactly, relative to its plan
 * directory, so a plan whose own path contains `tasks/` is never mistaken for a
 * packet and a path outside the plan is never a progress document.
 */
function documentKind(path: string, planRelPath: string): DocumentKind {
  if (!path.startsWith(`${planRelPath}/`)) {
    return "other"
  }
  const documentPath = path.slice(planRelPath.length + 1)
  if (TASK_PACKET_RELATIVE.test(documentPath)) {
    return "task"
  }
  return NAMED_KINDS.get(documentPath) ?? "other"
}

/**
 * Drop the given top-level frontmatter entries — each key line together with
 * its value's indented continuation lines — from a document's opening block
 * while keeping its `---` boundary, so moving a line across it or removing the
 * delimiters is a visible change. A document without a block and one whose
 * block holds only dropped entries share one form: the factory may add a block
 * solely to carry its status field.
 * @param entries Global, multiline patterns from `frontmatterKeyPattern`.
 */
function withoutFrontmatterKeys(text: string, entries: readonly RegExp[]): string {
  const match = frontmatterHeaderPattern.exec(text)
  if (!match) {
    return `${NO_FRONTMATTER}${text}`
  }
  const block = entries.reduce(
    // A replacer function keeps the stand-in literal; each span covers whole lines.
    (rest, entry) => rest.replace(entry, () => DROPPED_ENTRY),
    match.groups?.frontmatter ?? "",
  )
  const kept = block.split(lineBreakPattern).filter((line) => line !== DROPPED_ENTRY)
  const body = text.slice(match[0].length)
  // Lines are kept verbatim: blank lines inside a YAML block scalar are content.
  if (kept.every((line) => BLANK_LINE.test(line))) {
    return `${NO_FRONTMATTER}${body}`
  }
  return `---\n${kept.join("\n")}\n---\n${body}`
}

/** Normalize a plan document to the content the factory itself never changes. */
function maskPlanDocument(kind: DocumentKind, text: string): string {
  if (kind === "task") {
    return withoutFrontmatterKeys(text, TASK_FACTORY_ENTRIES).trimEnd()
  }
  if (kind === "plan" || kind === "status") {
    return withoutFrontmatterKeys(text, PLAN_FACTORY_ENTRIES).trimEnd()
  }
  return text
}

/**
 * Whether a STATUS.md revision differs from the approved one only by the
 * factory's status field and appended run notes: all approved text, including
 * any approved run notes and later sections, is preserved verbatim, and new
 * text appears only at the end of the Factory runs section (which may be added
 * as the document's last section).
 */
function statusRecordPreserved(approvedText: string, currentText: string): boolean {
  const approved = factoryRunsSections(maskPlanDocument("status", approvedText))
  const current = factoryRunsSections(maskPlanDocument("status", currentText))
  if (current.heading === undefined) {
    return approved.heading === undefined && approved.before === current.before
  }
  if (
    approved.before.trimEnd() !== current.before.trimEnd() ||
    approved.after.trimEnd() !== current.after.trimEnd()
  ) {
    return false
  }
  return appendsTo(current.runs, approved.runs)
}

/**
 * Whether `current` run notes keep every `approved` note verbatim and only add
 * whole lines after them; trailing whitespace is not content.
 */
function appendsTo(current: string, approved: string): boolean {
  const kept = approved.trimEnd()
  const extended = current.trimEnd()
  // Additions must start on a new line, so no approved run note can be extended in place.
  return extended.startsWith(kept) && APPENDED_LINES.test(extended.slice(kept.length))
}

function progressUpdates(kind: DocumentKind, text: string): Record<string, string> {
  if (kind === "other") {
    return {}
  }
  let parsed: Frontmatter | undefined
  try {
    parsed = readFrontmatter(text)
  } catch {
    // Unreadable progress carries nothing forward; the approved text is used as-is.
    return {}
  }
  if (!parsed) {
    return {}
  }
  const { meta } = parsed
  const updates: Record<string, string> = {}
  let status: "done" | "failed" | "todo" | "in_progress" | "in_review" | "completed" | undefined
  if (kind === "task") {
    status = normalizeTaskStatus(meta.status)
  } else {
    status = normalizePlanStatus(meta.status)
  }
  if (status) {
    updates.status = status
  }
  if (kind === "task" && typeof meta.merged_as === "string") {
    updates.merged_as = JSON.stringify(meta.merged_as)
  }
  return updates
}

/**
 * Rebuild approved requirements while retaining committed host-owned progress
 * and run notes. A STATUS.md keeps its approved text and later sections; the
 * current run notes replace the approved ones only when they extend them.
 * @param current The run's committed text, or `undefined` when it has none.
 * @param planRelPath The plan directory, which decides the document's role.
 */
function repairedPlanDocument(
  path: string,
  approved: string,
  current: string | undefined,
  planRelPath: string,
): string {
  if (current === undefined) {
    return approved
  }
  const kind = documentKind(path, planRelPath)
  const updates = progressUpdates(kind, current)
  // Every host-written break follows the approved record's line ending, so a CRLF record never gains bare LF.
  const eol = documentLineEnding(approved)
  let text = approved
  if (Object.keys(updates).length > 0) {
    text = withFrontmatterBlock(text, updates, eol)
  }
  if (kind !== "status") {
    return text
  }
  const notes = factoryRunsSections(current)
  if (notes.heading === undefined) {
    return text
  }
  const base = factoryRunsSections(text)
  // Without appended run notes the approved record is already the repaired one, kept byte for byte.
  if (notes.runs.trimEnd() === base.runs.trimEnd() || !appendsTo(notes.runs, base.runs)) {
    return text
  }
  const { runs } = notes
  let after: string
  if (base.after === "") {
    after = ""
  } else {
    after = `${eol}${base.after}`
  }
  return `${base.before.trimEnd()}${eol}${eol}${base.heading ?? notes.heading}${runs.trimEnd()}${eol}${after}`
}

/**
 * Compare a plan directory's record between the approved revision and the run's
 * current revision, returning one issue per change the factory did not make
 * itself. The only host-owned edits are the `status` frontmatter field (PLAN.md,
 * STATUS.md, and each task packet), a task packet's `merged_as`, and run notes
 * appended to the end of STATUS.md's Factory runs section; every other
 * difference — an altered Step, a rewritten Done when, a line moved across the
 * frontmatter boundary, a deleted or added packet — requires repair and fresh
 * verification before landing.
 */
async function planRecordIntegrityIssues(
  repo: string,
  planRelPath: string,
  approvedRef: string,
  currentRef: string,
): Promise<string[]> {
  const [approved, current] = await Promise.all([
    planRecordEntries(repo, approvedRef, planRelPath),
    planRecordEntries(repo, currentRef, planRelPath),
  ])
  const issues: string[] = []
  for (const path of approved.keys()) {
    if (!current.has(path)) {
      issues.push(`${path}: deleted from the plan record`)
    }
  }
  for (const path of current.keys()) {
    if (!approved.has(path)) {
      issues.push(`${path}: added to the plan record`)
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
      issues.push(`${path}: changed plan record file mode`)
      return
    }
    if (before.oid === after.oid) {
      return
    }
    if (!progressDocument(path, planRelPath)) {
      issues.push(`${path}: changed beyond the factory's status fields`)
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
      issues.push(`${path}: changed beyond the factory's status fields`)
    }
  })
  return issues
}

export type { PlanRecordEntry }
export {
  approvedPlanRef,
  planRecordEntries,
  planRecordIntegrityIssues,
  progressDocument,
  repairedPlanDocument,
  restorePlanRecord,
  taskPacketDocument,
  verifyPlanRecordReadiness,
}
