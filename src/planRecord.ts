/** Host-owned plan-record guard: restore and verify the plan documents a run must not rewrite. */
import { gitOk } from "./git.ts"
import { frontmatterHeaderPattern } from "./patterns.ts"
import {
  type Frontmatter,
  normalizePlanStatus,
  normalizeTaskStatus,
  readFrontmatter,
  withFrontmatter,
} from "./plan.ts"
import type { Checkpoint } from "./types.ts"

const STATUS_LINE = /^status\s*:/u
const MERGED_AS_LINE = /^merged_as\s*:/u
const FACTORY_RUNS_HEADING = /^## Factory runs\s*$/mu
const LINE_BREAK = /\r?\n/u

/** The latest owner-authorized plan revision; runs without an amendment use the saved base. */
export function approvedPlanRef(checkpoint: Pick<Checkpoint, "base" | "planApproved">): string {
  return checkpoint.planApproved ?? checkpoint.base
}

/**
 * Restore a plan directory in `cwd` to its committed state: every tracked plan
 * document goes back to HEAD and untracked additions under it are removed. The
 * factory owns the plan record, so an agent turn — which may edit files through
 * the editor or through the shell, where permission rules cannot reach — may
 * never leave it changed. Called before every host commit that follows an agent
 * turn, and before landing.
 */
export async function restorePlanRecord(
  cwd: string,
  planRelPath: string,
  ref = "HEAD",
): Promise<void> {
  await gitOk(cwd, ["checkout", ref, "--", planRelPath])
  await gitOk(cwd, ["clean", "-fdq", "--", planRelPath])
}

/** Git tree identity, including mode: ancillary plan artifacts need not be UTF-8 text. */
export interface PlanRecordEntry {
  mode: string
  oid: string
}

/** Enumerate literal paths and blob identities without Git's display quoting or line splitting. */
export async function planRecordEntries(
  repo: string,
  ref: string,
  planRelPath: string,
): Promise<Map<string, PlanRecordEntry>> {
  const out = await gitOk(repo, ["ls-tree", "-r", "-z", ref, "--", planRelPath])
  return new Map(
    out
      .split("\0")
      .filter(Boolean)
      .map((entry) => {
        const separator = entry.indexOf("\t")
        const [mode, type, oid] = entry.slice(0, separator).split(" ")
        if (separator < 0 || !mode || type !== "blob" || !oid) {
          throw new Error(`unreadable plan record entry at ${ref}: ${entry}`)
        }
        return [entry.slice(separator + 1), { mode, oid }]
      }),
  )
}

/** Every file under `planRelPath` at `ref`, repository-relative and sorted, without trimming names. */
export async function planRecordFiles(
  repo: string,
  ref: string,
  planRelPath: string,
): Promise<string[]> {
  return [...(await planRecordEntries(repo, ref, planRelPath)).keys()].sort()
}

/** Only host-owned Markdown progress documents are decoded or have fields masked. */
export function progressDocument(path: string, planRelPath: string): boolean {
  return (
    path === `${planRelPath}/PLAN.md` ||
    path === `${planRelPath}/STATUS.md` ||
    (path.startsWith(`${planRelPath}/tasks/`) && path.endsWith(".md"))
  )
}

/** Drop the named frontmatter keys (top-level lines) from a document's opening block. */
function withoutFrontmatterKeys(text: string, drop: (line: string) => boolean): string {
  const match = frontmatterHeaderPattern.exec(text)
  if (!match) {
    return text
  }
  const frontmatter = (match.groups?.frontmatter ?? "")
    .split(LINE_BREAK)
    .filter((line) => !drop(line))
    .join("\n")
    .trim()
  const body = text.slice(match[0].length)
  return frontmatter === "" ? body : `${frontmatter}\n${body}`
}

/** Normalize a plan document to the content the factory itself never changes. */
function maskPlanDocument(path: string, text: string): string {
  if (path.includes("/tasks/")) {
    return withoutFrontmatterKeys(
      text,
      (line) => STATUS_LINE.test(line) || MERGED_AS_LINE.test(line),
    ).trimEnd()
  }
  if (path.endsWith("/STATUS.md")) {
    const masked = withoutFrontmatterKeys(text, (line) => STATUS_LINE.test(line))
    const heading = masked.search(FACTORY_RUNS_HEADING)
    return (heading === -1 ? masked : masked.slice(0, heading)).trimEnd()
  }
  if (path.endsWith("/PLAN.md")) {
    return withoutFrontmatterKeys(text, (line) => STATUS_LINE.test(line)).trimEnd()
  }
  return text
}

function progressUpdates(path: string, text: string): Record<string, string> {
  let parsed: Frontmatter | undefined
  try {
    parsed = readFrontmatter(text)
  } catch {
    // Unreadable progress carries nothing forward; the approved text is used as-is.
    return {}
  }
  if (!parsed) return {}
  const { meta } = parsed
  const updates: Record<string, string> = {}
  const task = path.includes("/tasks/")
  const document = task || path.endsWith("/PLAN.md") || path.endsWith("/STATUS.md")
  const status = task ? normalizeTaskStatus(meta.status) : normalizePlanStatus(meta.status)
  if (document && status) updates.status = status
  if (task && typeof meta.merged_as === "string") updates.merged_as = JSON.stringify(meta.merged_as)
  return updates
}

/** Rebuild approved requirements while retaining committed host-owned progress and run notes. */
export function repairedPlanDocument(path: string, approved: string, current?: string): string {
  if (current === undefined) return approved
  const updates = progressUpdates(path, current)
  let text = approved
  if (Object.keys(updates).length > 0) {
    text = withFrontmatter(
      frontmatterHeaderPattern.test(text) ? text : `---\n\n---\n${text}`,
      updates,
    )
  }
  if (path.endsWith("/STATUS.md")) {
    const heading = current.search(FACTORY_RUNS_HEADING)
    if (heading !== -1) {
      const approvedHeading = text.search(FACTORY_RUNS_HEADING)
      text = `${(approvedHeading === -1 ? text : text.slice(0, approvedHeading)).trimEnd()}\n\n${current.slice(heading)}`
    }
  }
  return text
}

/**
 * Compare a plan directory's record between the approved revision and the run's
 * current revision, returning one issue per change the factory did not make
 * itself. The only host-owned edits are the `status` frontmatter field (PLAN.md,
 * STATUS.md, and each task packet) and a task packet's `merged_as`; every other
 * difference — an altered Step, a rewritten Done when, a deleted or added
 * packet — requires repair and fresh verification before landing.
 */
export async function planRecordIntegrityIssues(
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
  await [...approved].reduce(async (previous, [path, before]) => {
    await previous
    const after = current.get(path)
    if (!after) return
    if (before.mode !== after.mode) {
      issues.push(`${path}: changed plan record file mode`)
      return
    }
    if (before.oid === after.oid) return
    if (!progressDocument(path, planRelPath)) {
      issues.push(`${path}: changed beyond the factory's status fields`)
      return
    }
    const approvedText = await gitOk(repo, ["show", `${approvedRef}:${path}`])
    const currentText = await gitOk(repo, ["show", `${currentRef}:${path}`])
    if (maskPlanDocument(path, approvedText) !== maskPlanDocument(path, currentText)) {
      issues.push(`${path}: changed beyond the factory's status fields`)
    }
  }, Promise.resolve())
  return issues
}
