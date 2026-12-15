/**
 * Single source for where approved plan records live. Filesystem helpers join
 * onto a checkout root; the repository-relative forms are Git pathspecs and
 * checkpoint fields, which always use `/` separators.
 */
import { realpath } from "node:fs/promises"
import { basename, isAbsolute, join, relative, sep } from "node:path"
import { compareCodeUnits } from "./compare.ts"
import { unlessAbsent } from "./fsPath.ts"
import { planDirectoryPattern } from "./patterns.ts"
import type { Plan } from "./types.ts"

/** The most documents read concurrently within one plan or its dependency list. */
const PLAN_DOCUMENT_READ_LIMIT = 4

/** Repository-relative directory of every approved plan record; roles never write it during execution. */
const PLAN_RECORDS_ROOT = "docs/plans"
/**
 * File name of a plan's own status record inside its record directory; the
 * cross-plan roll-up board inside {@link PLAN_RECORDS_ROOT} shares the name.
 */
const PLAN_STATUS_DOCUMENT = "STATUS.md"
/**
 * File name of a plan's scope document inside its record directory: the
 * frontmatter (status, dependencies, proofs) and the scope every role reads.
 */
const PLAN_SCOPE_DOCUMENT = "PLAN.md"
/**
 * File name of a plan's architecture document inside its record directory,
 * which declares the invariants and interfaces task packets cite.
 */
const PLAN_ARCHITECTURE_DOCUMENT = "ARCHITECTURE.md"
/**
 * Documents every plan record directory must hold, in the canonical review
 * order; task packets under {@link TASK_PACKETS_DIRECTORY} follow them.
 */
const PLAN_DOCUMENTS: readonly string[] = [
  PLAN_SCOPE_DOCUMENT,
  PLAN_ARCHITECTURE_DOCUMENT,
  PLAN_STATUS_DOCUMENT,
]
/** Directory, relative to a plan's record directory, that holds its task packets. */
const TASK_PACKETS_DIRECTORY = "tasks"
/** Review rank of a task packet, after every {@link PLAN_DOCUMENTS} entry. */
const TASK_PACKET_SORT_ORDER = 10
/** Review rank of any other file, after every task packet. */
const OTHER_FILE_SORT_ORDER = 20
/**
 * Return a sorted copy of plan-directory-relative, `/`-joined `paths` with the
 * plan's own documents before its task packets and every other file. Ranking
 * uses the exact relative path, so a nested fixture named like a plan document
 * or a file under some other `tasks/` directory is not promoted.
 */
function planDocOrder(paths: string[]): string[] {
  const packetPrefix = `${TASK_PACKETS_DIRECTORY}/`
  const rank = (path: string): number => {
    const doc = PLAN_DOCUMENTS.indexOf(path)
    if (doc >= 0) {
      return doc
    }
    if (path.startsWith(packetPrefix) && !path.slice(packetPrefix.length).includes("/")) {
      return TASK_PACKET_SORT_ORDER
    }
    return OTHER_FILE_SORT_ORDER
  }
  return [...paths].sort((a, b) => rank(a) - rank(b) || compareCodeUnits(a, b))
}
/** File name of one task packet, from the extension-free `file` a task carries. */
function taskPacketName(file: string): string {
  return `${file}.md`
}
/** One task packet's path relative to its plan's record directory, with `/` separators. */
function taskPacketRelPath(file: string): string {
  return `${TASK_PACKETS_DIRECTORY}/${taskPacketName(file)}`
}
/**
 * File name of the plan owner's amendment authorization record inside a plan's
 * record directory. The single definition every packet and the host check share,
 * so roles are always pointed at the exact record the host honors.
 */
const PLAN_AUTHORIZATION_RECORD = "AUTHORIZATION.md"
/** File name of the cross-plan completion roll-up board inside {@link PLAN_RECORDS_ROOT}. */
const ROLLUP_FILE = PLAN_STATUS_DOCUMENT
/** Repository-relative path of the cross-plan completion roll-up board. */
const PLAN_ROLLUP_RECORD = `${PLAN_RECORDS_ROOT}/${ROLLUP_FILE}`

/** Repository-relative directory of one plan's records, as Git pathspecs spell it. */
function planRecordDir(slug: string): string {
  return `${PLAN_RECORDS_ROOT}/${slug}`
}

/** Absolute directory holding every plan record of a checkout. */
function plansDirPath(root: string): string {
  return join(root, PLAN_RECORDS_ROOT)
}

/** Absolute record directory of one plan in a checkout. */
function planDirPath(root: string, slug: string): string {
  return join(plansDirPath(root), slug)
}

/** Path of one plan's own status record inside its record directory `planDir`. */
function planStatusPath(planDir: string): string {
  return join(planDir, PLAN_STATUS_DOCUMENT)
}

/** Repository-relative path of one plan's amendment authorization record, with `/` separators. */
function planAuthorizationRelPath(relPath: string): string {
  return `${relPath}/${PLAN_AUTHORIZATION_RECORD}`
}

/** Absolute path of one plan's amendment authorization record, from its repository-relative directory. */
function planAuthorizationPath(root: string, relPath: string): string {
  return join(root, relPath, PLAN_AUTHORIZATION_RECORD)
}

/** An optional trailing slash, which a directory prefix must end with exactly one of. */
const TRAILING_SLASH = /\/?$/u

/**
 * Whether the `/`-separated path `path` is `root` itself or lies beneath it,
 * comparing whole path segments: `docs/plans/a-b` is not inside `docs/plans/a`.
 * A root that already ends in `/` (the filesystem root `/`) is a prefix as written.
 */
function inPathTree(path: string, root: string): boolean {
  return path === root || path.startsWith(root.replace(TRAILING_SLASH, "/"))
}

/** Absolute path of a checkout's cross-plan completion roll-up board. */
function rollupPath(root: string): string {
  return join(plansDirPath(root), ROLLUP_FILE)
}

/** A path's canonical form and its `/`-joined position inside a canonical checkout. */
interface CanonicalCheckoutChild {
  canonicalPath: string
  rel: string
}

/**
 * The lexical position of `path` strictly inside `root`, with platform
 * separators, or undefined for `root` itself or any path outside it (a `..`
 * step or a different drive). The single containment rule: it resolves no
 * links, so callers needing canonical containment pass canonical paths.
 */
function relativeInside(root: string, path: string): string | undefined {
  const rel = relative(root, path)
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return undefined
  }
  return rel
}

/**
 * Canonicalize `path` and place it strictly inside the canonical checkout
 * `root`, following symlinks on both sides so a link cannot smuggle a path
 * outside. The single containment rule shared by every plan-location check.
 * @returns `undefined` for the checkout itself or any path outside it.
 * @throws {Error} When either path cannot be canonicalized (for example, it is missing).
 */
async function canonicalCheckoutChild(
  root: string,
  path: string,
): Promise<CanonicalCheckoutChild | undefined> {
  const [canonicalRoot, canonicalPath] = await Promise.all([realpath(root), realpath(path)])
  const rel = relativeInside(canonicalRoot, canonicalPath)
  if (rel === undefined) {
    return undefined
  }
  return { canonicalPath, rel: rel.split(sep).join("/") }
}

/**
 * Checkout-relative, `/`-joined plan-record directory derived from the
 * canonical checkout and plan directory under {@link canonicalCheckoutChild},
 * so plans resolved outside `docs/plans` are judged where they actually live.
 * @throws {Error} When the plan directory is not strictly inside the checkout.
 */
async function planRecordRelPath(root: string, plan: Pick<Plan, "dir">): Promise<string> {
  const child = await canonicalCheckoutChild(root, plan.dir)
  if (child === undefined) {
    throw new Error(`plan record must be inside the checkout: ${plan.dir}`)
  }
  return child.rel
}

/**
 * Whether a loaded plan is the published record its slug names: the slug must
 * be a valid `NNNN-slug` plan name, because it becomes branch, checkpoint and
 * roll-up identity, and the plan must be the canonical `docs/plans/<slug>`
 * entry. `plan.dir` is already canonical, so the entry is compared after
 * resolving its own symlinks; a symlinked published entry is accepted, while
 * any other in-repo directory, or a missing entry, is not.
 */
async function isPublishedPlan(
  root: string,
  plan: { dir: string; slug: string },
): Promise<boolean> {
  if (!planDirectoryPattern.test(plan.slug)) {
    return false
  }
  const published = await unlessAbsent(realpath(planDirPath(root, plan.slug)))
  return published === plan.dir
}

/**
 * Refuse a resolved plan directory that is not the published record its name
 * identifies, before the plan is parsed or any lock, branch or model spend.
 * `directory` must be canonical, as `resolvePlanDir` returns it; the slug is its
 * basename, exactly as `loadPlan` derives it.
 * @param purpose Names the refused admission in the error message.
 * @throws {Error} A `refused:` error when the directory is not a published plan
 *   under {@link PLAN_RECORDS_ROOT}.
 */
async function requirePublishedPlan(
  root: string,
  directory: string,
  purpose: "implementation" | "recovery",
): Promise<void> {
  if (!(await isPublishedPlan(root, { dir: directory, slug: basename(directory) }))) {
    throw new Error(`refused: ${purpose} requires the published plan under ${PLAN_RECORDS_ROOT}`)
  }
}

export {
  canonicalCheckoutChild,
  inPathTree,
  PLAN_ARCHITECTURE_DOCUMENT,
  PLAN_AUTHORIZATION_RECORD,
  PLAN_DOCUMENT_READ_LIMIT,
  PLAN_DOCUMENTS,
  PLAN_RECORDS_ROOT,
  PLAN_ROLLUP_RECORD,
  PLAN_SCOPE_DOCUMENT,
  PLAN_STATUS_DOCUMENT,
  planAuthorizationPath,
  planAuthorizationRelPath,
  planDirPath,
  planDocOrder,
  planRecordDir,
  planRecordRelPath,
  planStatusPath,
  plansDirPath,
  relativeInside,
  requirePublishedPlan,
  rollupPath,
  TASK_PACKETS_DIRECTORY,
  taskPacketName,
  taskPacketRelPath,
}
