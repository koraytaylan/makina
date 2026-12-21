/**
 * The engine's answer to the mod's request for a page of a plan's documents: the plan the dashboard
 * lists under the slug, with its documents as the dashboard read them (a plan still staged on a planning
 * branch included), as lines, their digest and total, and the page from the requested line.
 */

import { stat } from "node:fs/promises"
import { join } from "node:path"
import { countOf } from "@makina/core/countText.ts"
import { loadDashboardPlan } from "@makina/core/dashboard.ts"
import type { DashboardFile, DashboardPlan } from "@makina/core/dashboardTypes.ts"
import { reloadSafeRegistry } from "@makina/core/hostRegistry.ts"
import { lineBreakPattern } from "@makina/core/patterns.ts"
import { PLAN_RECORDS_ROOT } from "@makina/core/planPaths.ts"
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

const PLAN_TASKS_DIRECTORY = "tasks"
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

/** Count all lines but materialize only the prefix the pane can show. */
function planDocumentLines(plan: DashboardPlan): PanePlanDocLine[] {
  const lines: PanePlanDocLine[] = []
  let total = 0
  const add = (kind: PanePlanDocLine["kind"], text: string): void => {
    total += 1
    if (lines.length < PANE_PLAN_DOC_MAX_LINES) {
      lines.push({ kind, text: paneText(text, PANE_PLAN_DOC_LINE_CHARACTERS) })
    }
  }
  for (const file of plan.files) {
    add("file", file.path)
    if (file.unreadable !== undefined) {
      add("note", `${UNREADABLE_DOCUMENT_TEXT}: ${file.unreadable}`)
    } else if (file.content === "") {
      add("note", EMPTY_DOCUMENT_TEXT)
    } else {
      let start = 0
      for (const end of file.content.matchAll(new RegExp(lineBreakPattern, "gu"))) {
        add("text", file.content.slice(start, end.index))
        start = end.index + end[0].length
      }
      if (start < file.content.length) {
        add("text", file.content.slice(start))
      }
    }
  }
  if (plan.readError !== undefined) {
    add("note", plan.readError)
  } else if (plan.files.length === 0) {
    add("note", NO_DOCUMENTS_TEXT)
  }
  if (total > lines.length) {
    lines.push({ kind: "note", text: leftOutText(total - lines.length) })
  }
  return lines
}

const PANE_PLAN_DOC_CACHE_NAME = "claude.panePlanDocCache"
const MAX_CACHED_PLAN_DOCS = 64

interface FileStatSig {
  readonly path: string
  readonly sig: string
}

interface CachedPlanDoc {
  readonly files: readonly DashboardFile[]
  readonly fileStats: readonly FileStatSig[] | undefined
  readonly readError: string | undefined
  readonly digest: string
  readonly wire: readonly PanePlanDocLine[]
}

function planDocCache(): Map<string, CachedPlanDoc> {
  return reloadSafeRegistry(PANE_PLAN_DOC_CACHE_NAME, () => new Map<string, CachedPlanDoc>())
}

async function fileStatSignature(path: string): Promise<string | undefined> {
  try {
    const st = await stat(path, { bigint: true })
    return `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`
  } catch {
    return undefined
  }
}

async function capturePlanDocStats(
  root: string,
  slug: string,
  files: readonly DashboardFile[],
): Promise<FileStatSig[] | undefined> {
  const planDir = join(root, PLAN_RECORDS_ROOT, slug)
  const [dirSig, tasksSig, fileSigs] = await Promise.all([
    fileStatSignature(planDir),
    fileStatSignature(join(planDir, PLAN_TASKS_DIRECTORY)),
    Promise.all(
      files.map(async (file) => ({
        path: file.path,
        sig: await fileStatSignature(join(planDir, file.path)),
      })),
    ),
  ])
  if (dirSig === undefined || fileSigs.some((entry) => entry.sig === undefined)) {
    return undefined
  }
  return [
    { path: PLAN_RECORDS_ROOT, sig: dirSig },
    { path: PLAN_TASKS_DIRECTORY, sig: tasksSig ?? "missing" },
    ...fileSigs.map((entry) => ({ path: entry.path, sig: entry.sig ?? "" })),
  ]
}

async function planDocStatsUnchanged(
  root: string,
  slug: string,
  cached: CachedPlanDoc,
): Promise<boolean> {
  if (cached.fileStats === undefined) {
    return false
  }
  const expected = await capturePlanDocStats(root, slug, cached.files)
  if (expected === undefined || expected.length !== cached.fileStats.length) {
    return false
  }
  return expected.every((entry, index) => entry.sig === cached.fileStats?.[index]?.sig)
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

async function cachedPlanDocFrames(
  root: string,
  slug: string,
  start: number,
): Promise<{ readonly digest: string; readonly wire: readonly PanePlanDocLine[] }> {
  const key = `${root}\0${slug}`
  const cache = planDocCache()
  const hit = cache.get(key)
  // Page zero rediscovers nested documents. Known file signatures only validate a continuation.
  if (start > 0 && hit !== undefined && (await planDocStatsUnchanged(root, slug, hit))) {
    return { digest: hit.digest, wire: hit.wire }
  }
  const plan = await loadDashboardPlan(root, slug)
  const files = plan?.files ?? []
  const readError = plan?.readError
  const fileStats = await capturePlanDocStats(root, slug, files)
  if (hit !== undefined && samePlanDocSource(hit, files, readError)) {
    cache.set(key, { ...hit, fileStats })
    return { digest: hit.digest, wire: hit.wire }
  }
  let wire: PanePlanDocLine[] = []
  if (plan !== undefined) {
    wire = planDocumentLines(plan)
  }
  const digest = sha256Hex(JSON.stringify(wire))
  if (cache.size >= MAX_CACHED_PLAN_DOCS && !cache.has(key)) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) {
      cache.delete(oldest)
    }
  }
  cache.set(key, { files, fileStats, readError, digest, wire })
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
  const { digest, wire } = await cachedPlanDocFrames(root, request.plan, request.start)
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
