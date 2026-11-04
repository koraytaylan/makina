import { RETRY_BACKOFF_CEILING_MS } from "../src/backoff.ts"
import { BRIDGE_RETRY_BACKOFF_MS, BRIDGE_TOOL_NAMES } from "../src/claude/bridgeProtocol.ts"

const FAILURE_COUNT = 7
export const DOUBLING = 2

/** Backoff sleeps after each consecutive poll failure: doubling from the base, then capped. */
export const BACKOFF_SERIES_MS = Array.from({ length: FAILURE_COUNT }, (_, index) =>
  Math.min(BRIDGE_RETRY_BACKOFF_MS * DOUBLING ** index, RETRY_BACKOFF_CEILING_MS),
)

/** The backoff delay after each of `count` consecutive failures, doubling from the base and capped. */
export function backoffSeriesMs(count: number): number[] {
  return Array.from({ length: count }, (_, index) =>
    Math.min(BRIDGE_RETRY_BACKOFF_MS * DOUBLING ** index, RETRY_BACKOFF_CEILING_MS),
  )
}

/** The internal bridge tool names a transcript line spells, which the person never calls. */
export function bridgeToolNamesIn(text: string | undefined): string[] {
  return BRIDGE_TOOL_NAMES.filter((name) => (text ?? "").includes(name))
}
