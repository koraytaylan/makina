import { legacyPacketFilenamePattern } from "./patterns.ts"
import { PLAN_STATUSES, type PlanStatus, TASK_STATUSES, type TaskStatus } from "./types.ts"

const STATUS_SEPARATOR_PATTERN = /[\s-]+/gu
/**
 * The task id a packet filename carries under the exact `WWSS-task-id.md`
 * contract the loader validates, or `undefined` for any other name.
 */
function packetFilenameId(name: string): string | undefined {
  return legacyPacketFilenamePattern.exec(name)?.groups?.id
}

/** Normalize the common authoring synonym to the factory's canonical status. */
function normalizeTaskStatus(value: unknown): TaskStatus | undefined {
  let status: unknown
  if (value === "planned") {
    status = "todo"
  } else {
    status = value
  }
  if (TASK_STATUSES.includes(status as TaskStatus)) {
    return status as TaskStatus
  }
  return undefined
}

/** Normalize the common authoring synonyms to the factory's canonical plan status. */
function normalizePlanStatus(value: unknown): PlanStatus | undefined {
  if (typeof value !== "string") {
    return undefined
  }
  const key = value.trim().toLowerCase().replace(STATUS_SEPARATOR_PATTERN, "_")
  let status: string
  if (key === "planned" || key === "not_started") {
    status = "todo"
  } else if (key === "done" || key === "complete") {
    status = "completed"
  } else {
    status = key
  }
  if (PLAN_STATUSES.includes(status as PlanStatus)) {
    return status as PlanStatus
  }
  return undefined
}

export { normalizePlanStatus, normalizeTaskStatus, packetFilenameId }
