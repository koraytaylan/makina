/** Host-owned plan-record guard: restore and verify the plan documents a run must not rewrite. */
import { parse as parseYaml } from "yaml"
import { git, gitOk } from "./git.ts"
import { normalizePlanStatus, normalizeTaskStatus, withFrontmatter } from "./plan.ts"

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u
const STATUS_LINE = /^status\s*:/u
const MERGED_AS_LINE = /^merged_as\s*:/u
const FACTORY_RUNS_HEADING = /^## Factory runs\s*$/mu
const LINE_BREAK = /\r?\n/u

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

/** Every file under `planRelPath` at `ref`, repository-relative and sorted. */
export async function planRecordFiles(
  repo: string,
  ref: string,
  planRelPath: string,
): Promise<string[]> {
  const out = await gitOk(repo, ["ls-tree", "-r", "--name-only", ref, "--", planRelPath])
  return out
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .sort()
}

async function fileAt(repo: string, ref: string, path: string): Promise<string | undefined> {
  const result = await git(repo, ["show", `${ref}:${path}`])
  return result.code === 0 ? result.stdout : undefined
}

/** Drop the named frontmatter keys (top-level lines) from a document's opening block. */
function withoutFrontmatterKeys(text: string, drop: (line: string) => boolean): string {
  const match = FRONTMATTER.exec(text)
  if (!match) {
    return text
  }
  const frontmatter = match[1]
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
  const match = FRONTMATTER.exec(text)
  if (!match) return {}
  let parsed: unknown
  try {
    parsed = parseYaml(match[1])
  } catch {
    return {}
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {}
  const meta = parsed as Record<string, unknown>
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
    text = withFrontmatter(FRONTMATTER.test(text) ? text : `---\n\n---\n${text}`, updates)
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
    planRecordFiles(repo, approvedRef, planRelPath),
    planRecordFiles(repo, currentRef, planRelPath),
  ])
  const currentSet = new Set(current)
  const approvedSet = new Set(approved)
  const issues: string[] = []
  for (const path of approved) {
    if (!currentSet.has(path)) {
      issues.push(`${path}: deleted from the plan record`)
    }
  }
  for (const path of current) {
    if (!approvedSet.has(path)) {
      issues.push(`${path}: added to the plan record`)
    }
  }
  const compared = await Promise.all(
    approved
      .filter((entry) => currentSet.has(entry))
      .map(async (path) => {
        const [before, after] = await Promise.all([
          fileAt(repo, approvedRef, path),
          fileAt(repo, currentRef, path),
        ])
        return before !== undefined &&
          after !== undefined &&
          maskPlanDocument(path, before) !== maskPlanDocument(path, after)
          ? `${path}: changed beyond the factory's status fields`
          : undefined
      }),
  )
  issues.push(...compared.filter((issue): issue is string => issue !== undefined))
  return issues
}
