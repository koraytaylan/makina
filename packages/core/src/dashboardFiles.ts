import type { Dirent } from "node:fs"
import { lstat, readdir, readFile } from "node:fs/promises"
import { basename, join } from "node:path"
import { CHECKPOINT_FILE, loadCheckpoint, slugDir } from "./checkpoint.ts"
import type { Checkpoint } from "./checkpointTypes.ts"
import type { DashboardFile } from "./dashboardTypes.ts"
import { errorCode, plainFailureCause } from "./errorMessage.ts"
import { OVER_BOUND_CODE, readBoundedStateFile } from "./fsBoundedRead.ts"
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
import { MAX_PLAN_RECORD_BYTES, STATUS_TOO_LARGE } from "./status.ts"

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

type PlanReadFailure = "permission" | "missing" | "oversized" | "other"

const PLAN_READ_FAILURE_TEXT: Readonly<Record<PlanReadFailure, string>> = {
  permission: "could not read the plan files (permission denied)",
  missing: "a plan file is missing",
  oversized: STATUS_TOO_LARGE,
  other: "could not read the plan files",
}

function planReadFailureOf(error: unknown): PlanReadFailure {
  const code = errorCode(error)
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
    let content: string | undefined
    if (basename(path) === PLAN_STATUS_DOCUMENT) {
      content = await readBoundedStateFile(path, MAX_PLAN_RECORD_BYTES)
      if (content === undefined) {
        return undefined
      }
    } else {
      content = await readFile(path, "utf8")
    }
    if (signature !== undefined) {
      rememberDocument(path, { signature, content }, detail, scan)
    }
    return { content }
  } catch (error) {
    documentCache().delete(path)
    if (isMissingFileError(error)) {
      return undefined
    }
    if (errorCode(error) === OVER_BOUND_CODE) {
      return { content: "", unreadable: { cause: STATUS_TOO_LARGE, failure: "oversized" } }
    }
    return {
      content: "",
      unreadable: { cause: plainFailureCause(error), failure: planReadFailureOf(error) },
    }
  }
}

/** Report the most specific failure first. */
function planReadError(failures: ReadonlySet<PlanReadFailure>): string | undefined {
  const order = ["permission", "oversized", "other", "missing"] as const
  const failure = order.find((kind) => failures.has(kind))
  return failure && PLAN_READ_FAILURE_TEXT[failure]
}

type PlanFileSelection = "all" | "summary" | "summary-tasks" | typeof TASK_PACKETS_DIRECTORY

/** Detail browsing includes nested documents. Live summaries need only status, dependencies and, for some plans, direct packets. */
function selectedDocument(selection: PlanFileSelection, prefix: string, entry: Dirent): boolean {
  const { name } = entry
  if (!entry.isFile()) {
    return prefix === "" && name === PLAN_STATUS_DOCUMENT
  }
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
      if (selectedDocument(selection, prefix, entry)) {
        paths.push(path)
      } else if (entry.isDirectory() && selectedDirectory(selection, path)) {
        directories.push(path)
      }
    }
    await forEachSequentially(directories, walk)
  }
  await walk((selection === TASK_PACKETS_DIRECTORY && selection) || "")
  const files = await mapBounded(
    planDocOrder(paths),
    PLAN_DOCUMENT_READ_LIMIT,
    async (path): Promise<DashboardFile[]> => {
      const summary = path === PLAN_SCOPE_DOCUMENT || path === PLAN_STATUS_DOCUMENT
      let read: Awaited<ReturnType<typeof readDocument>>
      if (summary) {
        read = await readDocument(join(dir, path), undefined, scan)
      } else {
        read = await readDocument(join(dir, path), detail)
      }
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
    const st = await lstat(path, { bigint: true })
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
