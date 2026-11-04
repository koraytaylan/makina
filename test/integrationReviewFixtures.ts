import { join } from "node:path"
import { REVIEW_ID_KEY } from "../src/externalKeys.ts"
import { MAX_INTEGRATION_PACKET_BYTES } from "../src/integrationPacket.ts"
import type { IntegrationReviewRequest } from "../src/integrationReviewTypes.ts"
import { scratchInto } from "./execution.ts"

export const PARALLEL_BATCHES = 3
export const SLOW_REVIEW_MS = 20
export const FAST_REVIEW_MS = 1
export const STALL_LIMIT_MS = 10_000
export const BATCH_INDEX = /batch (\d+)\//u
export const BATCH_TOTAL = /batch \d+\/(\d+)/u
export const ID = "bound-scope"
export const SUMMARY =
  "Checked shared parser inputs, consumers and fail-closed ownership boundaries against source and gate evidence."
export const MANIFEST_PATH = /Read the host manifest at (.+?);/u
export const REPORT_PATH = /complete reviewer report and evidence: (.+)$/u
export const RETAINED_FINDINGS_PATH = /finding\(s\) retained at (.+?);/u
export const FIX_MANIFEST_PATH = /preserved losslessly in (.+?manifest\.json)/u

/** Fixture directories each lifecycle test file drains in its own `afterEach`; the hook is registered per file, never at import time. */
export const reviewDirectories: string[] = []
export const scratch = scratchInto(reviewDirectories, "makina-bounded-review-")

export async function fixture(packet = "source\n".repeat(MAX_INTEGRATION_PACKET_BYTES)) {
  const root = await scratch()
  return {
    packet,
    base: "published-oid",
    head: "reviewed-oid",
    worktree: root,
    evidenceRoot: join(root, "reviews"),
  }
}

export function accept(request: IntegrationReviewRequest, summary = SUMMARY) {
  return { verdict: "ACCEPT" as const, findings: [], [REVIEW_ID_KEY]: request.id, summary }
}
