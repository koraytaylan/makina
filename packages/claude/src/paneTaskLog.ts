/**
 * The engine's answer to the mod's request for a page of a task's full log: the task's log file read
 * from its checkout, its digest and total, and the page from the requested line.
 */

import { checkoutRoot } from "@makina/core/dashboard.ts"
import { sha256Hex } from "@makina/core/sha256.ts"
import { readTaskLog } from "@makina/core/taskLogFile.ts"
import { paneText } from "./paneFields.ts"
import {
  encodePaneLogPage,
  PANE_LOG_LINE_CHARACTERS,
  PANE_LOG_PAGE_CHARACTERS,
  parsePaneLogRequest,
} from "./paneTaskLogModel.ts"
import { replyPageEnd } from "./replyPage.ts"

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
  const root = await checkoutRoot(projectDir)
  const lines = (await readTaskLog(root, request.plan, request.task)) ?? []
  const wire = lines.map((line) => ({
    kind: line.kind,
    text: paneText(line.text, PANE_LOG_LINE_CHARACTERS * 2),
  }))
  const frame = {
    digest: sha256Hex(JSON.stringify(wire)),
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
