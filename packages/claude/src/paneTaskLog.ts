/**
 * The engine's answer to the mod's request for a page of a task's full log: the task's log file read
 * from its checkout, its digest and total, and the page from the requested line.
 */

import { stat } from "node:fs/promises"
import { reloadSafeRegistry } from "@makina/core/hostRegistry.ts"
import { sha256Hex } from "@makina/core/sha256.ts"
import { readTaskLog, taskLogPath } from "@makina/core/taskLogFile.ts"
import { cachedCheckoutRoot } from "./checkoutRootCache.ts"
import { paneText } from "./paneFields.ts"
import type { PaneLogLine } from "./paneLog.ts"
import {
  encodePaneLogPage,
  PANE_LOG_LINE_CHARACTERS,
  PANE_LOG_PAGE_CHARACTERS,
  parsePaneLogRequest,
} from "./paneTaskLogModel.ts"
import { replyPageEnd } from "./replyPage.ts"

const PANE_TASK_LOG_CACHE_NAME = "claude.paneTaskLogCache"
const MAX_CACHED_TASK_LOGS = 64
const RACY_CLEAN_WINDOW_MS = 50
const NANOSECONDS_PER_MILLISECOND = 1_000_000n

interface CachedLogFrames {
  readonly signature: string
  readonly digest: string
  readonly wire: readonly PaneLogLine[]
}

function logCache(): Map<string, CachedLogFrames> {
  return reloadSafeRegistry(PANE_TASK_LOG_CACHE_NAME, () => new Map<string, CachedLogFrames>())
}

async function readTaskLogFrames(
  root: string,
  plan: string,
  task: string,
): Promise<{ readonly digest: string; readonly wire: readonly PaneLogLine[] }> {
  const path = taskLogPath(root, plan, task)
  let signature: string | undefined
  let racyClean = false
  const cache = logCache()
  try {
    const st = await stat(path, { bigint: true })
    if (st.isFile()) {
      signature = `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`
      racyClean =
        Date.now() - Number(st.mtimeNs / NANOSECONDS_PER_MILLISECOND) >= RACY_CLEAN_WINDOW_MS
      const hit = cache.get(path)
      if (hit !== undefined && hit.signature === signature && racyClean) {
        return { digest: hit.digest, wire: hit.wire }
      }
    }
  } catch {
    // Missing/hashed logs fall through to `readTaskLog`.
  }
  const lines = (await readTaskLog(root, plan, task)) ?? []
  const wire = lines.map((line) => ({
    kind: line.kind,
    text: paneText(line.text, PANE_LOG_LINE_CHARACTERS * 2),
  }))
  const digest = sha256Hex(JSON.stringify(wire))
  if (signature !== undefined && racyClean) {
    if (cache.size >= MAX_CACHED_TASK_LOGS && !cache.has(path)) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) {
        cache.delete(oldest)
      }
    }
    cache.set(path, { signature, digest, wire })
  }
  return { digest, wire }
}

/**
 * The page a request names, encoded for the reply, or undefined when `args` is not such a request.
 * The log is read whole for its digest, so a page names the log it came from. Each line's text is
 * printable and well formed, and a page holds as many lines from its start as fit one reply.
 */
async function paneLogPageReply(args: string, projectDir: string): Promise<string | undefined> {
  const request = parsePaneLogRequest(args)
  if (request === undefined) {
    return undefined
  }
  const root = await cachedCheckoutRoot(projectDir)
  const { digest, wire } = await readTaskLogFrames(root, request.plan, request.task)
  const frame = {
    digest,
    total: wire.length,
    start: request.start,
  }
  const end = replyPageEnd(
    encodePaneLogPage({ ...frame, lines: [] }),
    wire,
    request.start,
    PANE_LOG_PAGE_CHARACTERS,
  )
  return encodePaneLogPage({ ...frame, lines: wire.slice(request.start, end) })
}

export { paneLogPageReply }
