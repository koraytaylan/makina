import type { Dirent } from "node:fs"
import { readdir, readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import { CHECKPOINT_FILE, loadCheckpoint, slugDir } from "./checkpoint.ts"
import type { Checkpoint } from "./checkpointTypes.ts"
import type { DashboardFile } from "./dashboardTypes.ts"
import { plainFailureCause } from "./errorMessage.ts"
import { isMissingFileError, statSignature } from "./fsPath.ts"
import {
  type BoundedCacheScan,
  boundedCacheScan,
  boundedTtlCache,
  reloadSafeRegistry,
} from "./hostRegistry.ts"
import { markdownFileCandidatePattern } from "./patterns.ts"
import {
  PLAN_DOCUMENT_READ_LIMIT,
  PLAN_SCOPE_DOCUMENT,
  PLAN_STATUS_DOCUMENT,
  planDocOrder,
  TASK_PACKETS_DIRECTORY,
} from "./planPaths.ts"
import { forEachSequentially, mapBounded } from "./sequential.ts"

const DOCUMENT_CACHE_NAME = "dashboard.planFileDocuments"
const DOCUMENT_SCAN_CACHE_NAME = "dashboard.summaryDocumentScan"
const CHECKPOINT_CACHE_NAME = "dashboard.checkpoints"
const MAX_CACHED_DOCUMENTS = 2048
const MAX_CACHED_DOCUMENT_CHARACTERS = 32_768
const MAX_CACHED_CHECKPOINTS = 512
const RACY_CLEAN_WINDOW_MS = 50

interface CachedDocument {
  readonly signature: string
  readonly content: string
}

type SummaryScan = BoundedCacheScan<CachedDocument>

function startSummaryScan(): SummaryScan {
  return boundedCacheScan(DOCUMENT_SCAN_CACHE_NAME, MAX_CACHED_DOCUMENTS)
}

/** A detail poll reuses only documents from its last displayed snapshot, after a fresh stat. */
interface DetailPoll {
  readonly previous?: ReadonlyMap<string, CachedDocument>
  readonly current: Map<string, CachedDocument>
}

interface CachedCheckpoint {
  readonly signature: string
  readonly checkpoint: Checkpoint
  readonly path: string
}

/** Keep the cache for one snapshot read separate from any preceding or concurrent read. */
interface CheckpointPoll {
  readonly previous?: ReadonlyMap<string, CachedCheckpoint>
  readonly current: Map<string, CachedCheckpoint>
}

function documentCache(): Map<string, CachedDocument> {
  return reloadSafeRegistry(DOCUMENT_CACHE_NAME, () => new Map<string, CachedDocument>())
}

function rememberDocument(
  path: string,
  entry: CachedDocument,
  detail?: DetailPoll,
  scan?: SummaryScan,
): void {
  if (detail) {
    detail.current.set(path, entry)
    return
  }
  if (entry.content.length > MAX_CACHED_DOCUMENT_CHARACTERS) {
    return
  }
  if (scan) {
    scan.keep(path, entry)
    return
  }
  const cache = documentCache()
  if (cache.has(path)) {
    cache.delete(path)
  } else if (cache.size >= MAX_CACHED_DOCUMENTS) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) {
      cache.delete(oldest)
    }
  }
  cache.set(path, entry)
}

/**
 * The kind of a plan read failure, named in plain words. The raw message is
 * never shown: it carries the errno code and an absolute path.
 */
type PlanReadFailure = "permission" | "missing" | "other"

/** The plain-words sentence for each kind of plan read failure. */
const PLAN_READ_FAILURE_TEXT: Readonly<Record<PlanReadFailure, string>> = {
  permission: "could not read the plan files (permission denied)",
  missing: "a plan file is missing",
  other: "could not read the plan files",
}

/** The kind of a plan read failure, from its errno code. */
function planReadFailureOf(error: unknown): PlanReadFailure {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code
  if (code === "EACCES" || code === "EPERM") {
    return "permission"
  }
  if (code === "ENOENT") {
    return "missing"
  }
  return "other"
}

async function readDocument(
  path: string,
  detail?: DetailPoll,
  scan?: SummaryScan,
): Promise<
  | {
      content: string
      unreadable?: { cause: string; failure: PlanReadFailure }
    }
  | undefined
> {
  const signature = await cacheableSignature(path)
  const cached = scan?.get(path) ?? detail?.previous?.get(path) ?? documentCache().get(path)
  if (cached !== undefined && cached.signature === signature) {
    rememberDocument(path, cached, detail, scan)
    return { content: cached.content }
  }
  try {
    const content = await readFile(path, "utf8")
    if (signature !== undefined) {
      rememberDocument(path, { signature, content }, detail, scan)
    }
    return { content }
  } catch (error) {
    documentCache().delete(path)
    if (isMissingFileError(error)) {
      return undefined
    }
    return {
      content: "",
      unreadable: { cause: plainFailureCause(error), failure: planReadFailureOf(error) },
    }
  }
}

/**
 * The plan-level summary of read failures in plain words, or undefined when
 * everything was read. The most specific cause present is named: permission
 * first, then any other read failure, then a missing file.
 */
function planReadError(failures: ReadonlySet<PlanReadFailure>): string | undefined {
  for (const failure of ["permission", "other", "missing"] as const) {
    if (failures.has(failure)) {
      return PLAN_READ_FAILURE_TEXT[failure]
    }
  }
  return undefined
}

type PlanFileSelection = "all" | "summary" | "summary-tasks" | typeof TASK_PACKETS_DIRECTORY

/** Detail browsing includes nested documents. Live summaries need only status, dependencies and, for some plans, direct packets. */
function selectedDocument(selection: PlanFileSelection, prefix: string, name: string): boolean {
  if (selection === "all" || prefix === TASK_PACKETS_DIRECTORY) {
    return markdownFileCandidatePattern.test(name)
  }
  return name === PLAN_SCOPE_DOCUMENT || name === PLAN_STATUS_DOCUMENT
}

function selectedDirectory(selection: PlanFileSelection, path: string): boolean {
  return selection === "all" || (selection === "summary-tasks" && path === TASK_PACKETS_DIRECTORY)
}

/**
 * Each directory and file fails in isolation. An absent entry is silent, while a failed read
 * keeps the other documents and is named in readError. Directory descent is sequential so its
 * fan-out cannot multiply the plan and file read limits.
 */
async function readPlanFiles(
  dir: string,
  selection: PlanFileSelection = "all",
  detail?: DetailPoll,
  scan?: SummaryScan,
): Promise<{ files: DashboardFile[]; readError?: string }> {
  const failures = new Set<PlanReadFailure>()
  const paths: string[] = []
  const walk = async (prefix: string): Promise<void> => {
    let entries: Dirent[]
    try {
      entries = await readdir(join(dir, prefix), { withFileTypes: true })
    } catch (error) {
      if (!isMissingFileError(error)) {
        failures.add(planReadFailureOf(error))
      }
      return
    }
    const directories: string[] = []
    for (const entry of entries) {
      const path = join(prefix, entry.name)
      if (entry.isFile() && selectedDocument(selection, prefix, entry.name)) {
        paths.push(path)
      } else if (entry.isDirectory() && selectedDirectory(selection, path)) {
        directories.push(path)
      }
    }
    await forEachSequentially(directories, walk)
  }
  if (selection === TASK_PACKETS_DIRECTORY) {
    await walk(selection)
  } else {
    await walk("")
  }
  const files = await mapBounded(
    planDocOrder(paths),
    PLAN_DOCUMENT_READ_LIMIT,
    async (path): Promise<DashboardFile[]> => {
      const summary = path === PLAN_SCOPE_DOCUMENT || path === PLAN_STATUS_DOCUMENT
      let poll = detail
      let summaryScan = scan
      if (summary) {
        poll = undefined
      } else {
        summaryScan = undefined
      }
      const read = await readDocument(join(dir, path), poll, summaryScan)
      if (read === undefined) {
        return []
      }
      if (read.unreadable === undefined) {
        return [{ path, content: read.content }]
      }
      failures.add(read.unreadable.failure)
      return [{ path, content: "", unreadable: read.unreadable.cause }]
    },
  )
  const readError = planReadError(failures)
  return { files: files.flat(), ...(readError && { readError }) }
}

/** A fresh signature outside the racy timestamp window; the actual read reports file errors. */
async function cacheableSignature(
  path: string,
  kind: "file" | "directory" = "file",
): Promise<string | undefined> {
  try {
    const st = await stat(path, { bigint: true })
    const expected = (kind === "file" && st.isFile()) || (kind === "directory" && st.isDirectory())
    if (expected && Date.now() - Number(st.mtimeMs) >= RACY_CLEAN_WINDOW_MS) {
      return statSignature(st)
    }
  } catch {
    // A failed probe never authorizes a cache hit or replaces the loader's outcome.
  }
}

const CHECKPOINT_CACHE = boundedTtlCache<CachedCheckpoint>(
  CHECKPOINT_CACHE_NAME,
  MAX_CACHED_CHECKPOINTS,
  0,
)

async function readCachedCheckpoint(
  root: string,
  slug: string,
  poll?: CheckpointPoll,
): Promise<Checkpoint | undefined> {
  const key = `${root}\0${slug}`
  const cached = poll?.previous?.get(key) ?? CHECKPOINT_CACHE.get(key)
  const path = cached?.path ?? join(slugDir(root, slug), CHECKPOINT_FILE)
  const signature = await cacheableSignature(path)
  if (cached !== undefined && cached.signature === signature) {
    poll?.current.set(key, cached)
    return cached.checkpoint
  }
  const checkpoint = await loadCheckpoint(root, slug)
  if (
    checkpoint !== undefined &&
    signature !== undefined &&
    signature === (await cacheableSignature(path))
  ) {
    const entry = { signature, checkpoint, path }
    CHECKPOINT_CACHE.set(key, entry)
    poll?.current.set(key, entry)
  }
  return checkpoint
}

export type { CheckpointPoll, DetailPoll, PlanFileSelection }
export {
  cacheableSignature,
  MAX_CACHED_DOCUMENTS,
  readCachedCheckpoint,
  readPlanFiles,
  startSummaryScan,
}
