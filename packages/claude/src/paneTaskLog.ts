/**
 * The engine's answer to the mod's request for a page of a task's full log: the task's log file read
 * from its checkout, its digest and total, and the page from the requested line.
 */

import { checkoutRoot } from "@makina/core/dashboard.ts"
import { sha256Hex } from "@makina/core/sha256.ts"
import { readTaskLog } from "@makina/core/taskLogFile.ts"
import {
  encodePaneLogPage,
  type PaneLogPage,
  pageLines,
  parsePaneLogRequest,
} from "./paneTaskLogModel.ts"

/**
 * The page a request names, encoded for the reply, or undefined when `args` is not such a request.
 * The log is read whole for its digest, so a page names the log it came from.
 */
async function paneLogPageReply(args: string, projectDir: string): Promise<string | undefined> {
  const request = parsePaneLogRequest(args)
  if (request === undefined) {
    return undefined
  }
  const root = await checkoutRoot(projectDir)
  const lines = (await readTaskLog(root, request.plan, request.task)) ?? []
  const wire = lines.map((line) => ({ kind: line.kind, text: line.text }))
  const page: PaneLogPage = {
    digest: sha256Hex(JSON.stringify(wire)),
    total: wire.length,
    start: request.start,
    lines: pageLines(wire, request.start),
  }
  return encodePaneLogPage(page)
}

export { paneLogPageReply }
