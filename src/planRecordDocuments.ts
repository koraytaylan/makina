/** Plan-record document roles and the masks that drop the fields the factory may rewrite before a comparison. */
import {
  frontmatterHeaderPattern,
  lineBreakPattern,
  planStatusBulletPattern,
  statusHeadingPattern,
  statusIntegrationBulletPattern,
  statusProgressBulletPattern,
} from "./patterns.ts"
import { frontmatterKeyPattern } from "./planFrontmatter.ts"
import { PLAN_SCOPE_DOCUMENT, PLAN_STATUS_DOCUMENT, TASK_PACKETS_DIRECTORY } from "./planPaths.ts"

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
// A packet relative to its plan directory: only its direct `tasks/` children, as the loader reads.
const TASK_PACKET_RELATIVE = new RegExp(`^${TASK_PACKETS_DIRECTORY}/[^/]+\\.md$`, "u")
/**
 * Masked form of a document with no frontmatter left: a NUL never appears in a
 * Markdown record, so this cannot collide with a document's own delimiters.
 */
const NO_FRONTMATTER = "\u0000no-frontmatter\n"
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

/** The STATUS.md summary lines completion rewrites, each the first of its kind, emptied in place. */
function withoutSummaryLines(text: string): string {
  return [
    statusHeadingPattern,
    planStatusBulletPattern,
    statusProgressBulletPattern,
    statusIntegrationBulletPattern,
  ].reduce((rest, line) => rest.replace(line, ""), text)
}

/** Normalize a plan document to the content the factory itself never changes. */
function maskPlanDocument(kind: DocumentKind, text: string): string {
  if (kind === "task") {
    return withoutFrontmatterKeys(text, TASK_FACTORY_ENTRIES).trimEnd()
  }
  if (kind === "status") {
    return withoutFrontmatterKeys(withoutSummaryLines(text), PLAN_FACTORY_ENTRIES).trimEnd()
  }
  if (kind === "plan") {
    return withoutFrontmatterKeys(text, PLAN_FACTORY_ENTRIES).trimEnd()
  }
  return text
}

export type { DocumentKind }
export { documentKind, maskPlanDocument, progressDocument, taskPacketDocument }
