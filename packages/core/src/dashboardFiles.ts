import type { Dirent } from "node:fs"
import { readdir, readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import { CHECKPOINT_FILE, loadCheckpoint, slugDir } from "./checkpoint.ts"
import type { Checkpoint } from "./checkpointTypes.ts"
import type { DashboardFile } from "./dashboardTypes.ts"
import { plainFailureCause } from "./errorMessage.ts"
import { isMissingFileError } from "./fsPath.ts"
import { boundedTtlCache, reloadSafeRegistry } from "./hostRegistry.ts"
import { markdownFileCandidatePattern } from "./patterns.ts"
import { planDocOrder } from "./planPaths.ts"

const DOCUMENT_CACHE_NAME = "dashboard.planFileDocuments"
const CHECKPOINT_CACHE_NAME = "dashboard.checkpoints"
const MAX_CACHED_DOCUMENTS = 2048
const MAX_CACHED_CHECKPOINTS = 512
const RACY_CLEAN_WINDOW_MS = 50
const NANOSECONDS_PER_MILLISECOND = 1_000_000n

interface CachedDocument {
  readonly signature: string
  readonly content: string
}

interface CachedCheckpoint {
  readonly signature: string
  readonly checkpoint: Checkpoint
}

function documentCache(): Map<string, CachedDocument> {
  return reloadSafeRegistry(DOCUMENT_CACHE_NAME, () => new Map<string, CachedDocument>())
}

function statSignature(st: {
  ino: bigint
  size: bigint
  mtimeNs: bigint
  ctimeNs: bigint
}): string {
  return `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`
}

function rememberDocument(path: string, entry: CachedDocument): void {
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

async function readDocument(path: string): Promise<
  | {
      content: string
      unreadable?: { cause: string; failure: PlanReadFailure }
    }
  | undefined
> {
  let signature: string | undefined
  let racyClean = false
  try {
    const st = await stat(path, { bigint: true })
    if (st.isFile()) {
      signature = statSignature(st)
      racyClean =
        Date.now() - Number(st.mtimeNs / NANOSECONDS_PER_MILLISECOND) >= RACY_CLEAN_WINDOW_MS
      const cache = documentCache()
      const cached = cache.get(path)
      if (cached !== undefined && cached.signature === signature && racyClean) {
        cache.delete(path)
        cache.set(path, cached)
        return { content: cached.content }
      }
    }
  } catch {
    // Missing or inaccessible files fall through so `readFile` reports the exact failure semantics.
  }
  try {
    const content = await readFile(path, "utf8")
    if (signature !== undefined && racyClean) {
      rememberDocument(path, { signature, content })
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

/**
 * Every markdown document under a plan directory, in review order. Each
 * directory and file fails in isolation: absence (a plan removed between
 * listing and reading) is silent, while any other failure keeps the readable
 * documents, marks an unreadable file instead of showing it as empty, and is
 * named in `readError`. A `subdirectory` limits the read to its direct documents.
 */
async function readPlanFiles(
  dir: string,
  subdirectory = "",
): Promise<{ files: DashboardFile[]; readError?: string }> {
  const failures = new Set<PlanReadFailure>()
  const paths: string[] = []
  const walk = async (absolute: string, prefix: string): Promise<void> => {
    let entries: Dirent[]
    try {
      entries = await readdir(absolute, { withFileTypes: true })
    } catch (error) {
      if (!isMissingFileError(error)) {
        failures.add(planReadFailureOf(error))
      }
      return
    }
    await Promise.all(
      entries.map(async (entry) => {
        let path: string
        if (prefix) {
          path = `${prefix}/${entry.name}`
        } else {
          path = entry.name
        }
        if (entry.isDirectory() && subdirectory === "") {
          await walk(join(absolute, entry.name), path)
        } else if (entry.isFile() && markdownFileCandidatePattern.test(entry.name)) {
          paths.push(path)
        }
      }),
    )
  }
  await walk(join(dir, subdirectory), subdirectory)
  const files = await Promise.all(
    planDocOrder(paths).map(async (path): Promise<DashboardFile[]> => {
      const read = await readDocument(join(dir, path))
      if (read === undefined) {
        return []
      }
      if (read.unreadable === undefined) {
        return [{ path, content: read.content }]
      }
      failures.add(read.unreadable.failure)
      return [{ path, content: "", unreadable: read.unreadable.cause }]
    }),
  )
  const readError = planReadError(failures)
  return { files: files.flat(), ...(readError && { readError }) }
}

async function readCachedCheckpoint(root: string, slug: string): Promise<Checkpoint | undefined> {
  const path = join(slugDir(root, slug), CHECKPOINT_FILE)
  const cache = boundedTtlCache<CachedCheckpoint>(CHECKPOINT_CACHE_NAME, MAX_CACHED_CHECKPOINTS, 0)
  let signature: string | undefined
  let racyClean = false
  try {
    const st = await stat(path, { bigint: true })
    if (st.isFile()) {
      signature = statSignature(st)
      racyClean =
        Date.now() - Number(st.mtimeNs / NANOSECONDS_PER_MILLISECOND) >= RACY_CLEAN_WINDOW_MS
      const cached = cache.get(path)
      if (cached !== undefined && cached.signature === signature && racyClean) {
        return cached.checkpoint
      }
    }
  } catch {
    // Missing or inaccessible files fall through so `loadCheckpoint` reports exact semantics.
  }
  const checkpoint = await loadCheckpoint(root, slug)
  if (checkpoint !== undefined && signature !== undefined && racyClean) {
    cache.set(path, { signature, checkpoint })
  }
  return checkpoint
}

export { readCachedCheckpoint, readPlanFiles }
