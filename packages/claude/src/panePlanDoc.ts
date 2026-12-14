/**
 * The engine's answer to the mod's request for a page of a plan's documents: the plan the dashboard
 * lists under the slug, with its documents as the dashboard read them (a plan still staged on a planning
 * branch included), as lines, their digest and total, and the page from the requested line.
 */

import { countOf } from "@makina/core/countText.ts"
import { loadDashboardPlan } from "@makina/core/dashboard.ts"
import type { DashboardFile, DashboardPlan } from "@makina/core/dashboardTypes.ts"
import { reloadSafeRegistry } from "@makina/core/hostRegistry.ts"
import { lineBreakPattern } from "@makina/core/patterns.ts"
import { sha256Hex } from "@makina/core/sha256.ts"
import { cachedCheckoutRoot } from "./checkoutRootCache.ts"
import { paneText } from "./paneFields.ts"
import {
  encodePanePlanDocPage,
  PANE_PLAN_DOC_LINE_CHARACTERS,
  PANE_PLAN_DOC_MAX_LINES,
  PANE_PLAN_DOC_PAGE_CHARACTERS,
  type PanePlanDocLine,
  parsePanePlanDocRequest,
} from "./panePlanDocModel.ts"
import { replyPageEnd } from "./replyPage.ts"

/** The note that stands for a document with no content. */
const EMPTY_DOCUMENT_TEXT = "(empty)"

/** The note that stands for a listed plan whose folder holds no document. */
const NO_DOCUMENTS_TEXT = "(no documents)"

/** What the note of a document that could not be read begins with, before its cause. */
const UNREADABLE_DOCUMENT_TEXT = "could not be read"

/** The note that ends a list cut at its bound: how many lines it left out, and where the files are. */
function leftOutText(omitted: number): string {
  return `${countOf(omitted, "more line")} left out; the files are in the plan's folder`
}

/** The lines of one document's content: its text split at its line breaks, without the break that ends it. */
function contentLines(content: string): PanePlanDocLine[] {
  const lines = content.split(lineBreakPattern)
  if (lines.at(-1) === "") {
    lines.pop()
  }
  return lines.map((text) => ({ kind: "text", text }))
}

/**
 * Every line of a plan's documents in the order the dashboard reads them: each document's path, then its
 * content, or a note where it is empty or could not be read, and last the plan's read failure if it has one.
 */
function planDocumentLines(plan: DashboardPlan): PanePlanDocLine[] {
  const lines: PanePlanDocLine[] = []
  for (const file of plan.files) {
    lines.push({ kind: "file", text: file.path })
    if (file.unreadable !== undefined) {
      lines.push({ kind: "note", text: `${UNREADABLE_DOCUMENT_TEXT}: ${file.unreadable}` })
    } else if (file.content === "") {
      lines.push({ kind: "note", text: EMPTY_DOCUMENT_TEXT })
    } else {
      lines.push(...contentLines(file.content))
    }
  }
  if (plan.readError !== undefined) {
    lines.push({ kind: "note", text: plan.readError })
  } else if (plan.files.length === 0) {
    lines.push({ kind: "note", text: NO_DOCUMENTS_TEXT })
  }
  return lines
}

/** The lines served for a plan: the documents' lines to the bound, and a note saying how many came after it. */
function boundedLines(lines: readonly PanePlanDocLine[]): PanePlanDocLine[] {
  const kept = lines.slice(0, PANE_PLAN_DOC_MAX_LINES)
  if (lines.length > kept.length) {
    kept.push({ kind: "note", text: leftOutText(lines.length - kept.length) })
  }
  return kept.map(({ kind, text }) => ({
    kind,
    text: paneText(text, PANE_PLAN_DOC_LINE_CHARACTERS),
  }))
}

const PANE_PLAN_DOC_CACHE_NAME = "claude.panePlanDocCache"
const MAX_CACHED_PLAN_DOCS = 64

interface CachedPlanDoc {
  readonly files: readonly DashboardFile[]
  readonly readError: string | undefined
  readonly digest: string
  readonly wire: readonly PanePlanDocLine[]
}

function planDocCache(): Map<string, CachedPlanDoc> {
  return reloadSafeRegistry(PANE_PLAN_DOC_CACHE_NAME, () => new Map<string, CachedPlanDoc>())
}

function samePlanDocSource(
  cached: CachedPlanDoc,
  files: readonly DashboardFile[],
  readError: string | undefined,
): boolean {
  if (cached.readError !== readError || cached.files.length !== files.length) {
    return false
  }
  return cached.files.every((left, index) => {
    const right = files[index]
    return (
      right !== undefined &&
      left.path === right.path &&
      left.unreadable === right.unreadable &&
      left.content === right.content
    )
  })
}

function cachedPlanDocFrames(
  root: string,
  slug: string,
  plan: DashboardPlan | undefined,
): { readonly digest: string; readonly wire: readonly PanePlanDocLine[] } {
  const files = plan?.files ?? []
  const readError = plan?.readError
  const key = `${root}\0${slug}`
  const cache = planDocCache()
  const hit = cache.get(key)
  if (hit !== undefined && samePlanDocSource(hit, files, readError)) {
    return { digest: hit.digest, wire: hit.wire }
  }
  let wire: PanePlanDocLine[] = []
  if (plan !== undefined) {
    wire = boundedLines(planDocumentLines(plan))
  }
  const digest = sha256Hex(JSON.stringify(wire))
  if (cache.size >= MAX_CACHED_PLAN_DOCS && !cache.has(key)) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) {
      cache.delete(oldest)
    }
  }
  cache.set(key, { files, readError, digest, wire })
  return { digest, wire }
}

/**
 * The page a request names, encoded for the reply, or undefined when `args` is not such a request. The
 * plan is read through the dashboard's own load, so the lines are what the dashboard shows, and the whole
 * list is digested so a page names the reading it came from. A plan the dashboard does not list has no
 * lines. Each line is printable and well formed, and a page holds as many lines from its start as fit
 * one reply.
 */
async function panePlanDocPageReply(args: string, projectDir: string): Promise<string | undefined> {
  const request = parsePanePlanDocRequest(args)
  if (request === undefined) {
    return undefined
  }
  const root = await cachedCheckoutRoot(projectDir)
  const plan = await loadDashboardPlan(root, request.plan)
  const { digest, wire } = cachedPlanDocFrames(root, request.plan, plan)
  const frame = {
    digest,
    total: wire.length,
    start: request.start,
  }
  const end = replyPageEnd(
    encodePanePlanDocPage({ ...frame, lines: [] }),
    wire,
    request.start,
    PANE_PLAN_DOC_PAGE_CHARACTERS,
  )
  return encodePanePlanDocPage({ ...frame, lines: wire.slice(request.start, end) })
}

export {
  EMPTY_DOCUMENT_TEXT,
  leftOutText,
  NO_DOCUMENTS_TEXT,
  panePlanDocPageReply,
  UNREADABLE_DOCUMENT_TEXT,
}
