/** Read-only views of the intake records: their status for a display, and the item a plan came from. */
import { listIntakeRecords } from "./intakeRecord.ts"
import type { IntakeRecord } from "./intakeRecordShape.ts"
import type { FactoryConfig } from "./types.ts"
import type { WorkSource } from "./workSource.ts"

/** One taken item as a status display shows it. */
type IntakeStatusEntry = Pick<
  IntakeRecord,
  "source" | "key" | "url" | "title" | "state" | "branch" | "plans" | "cause"
>

/**
 * Every item the configured source's intake has taken, in record order; none when the source is the
 * plan records.
 * @throws {Error} Naming the first record that cannot be read or is invalid.
 */
async function intakeStatus(root: string, config: FactoryConfig): Promise<IntakeStatusEntry[]> {
  if (config.source === undefined) {
    return []
  }
  const records = await listIntakeRecords(root, config.source.kind)
  return records.map(({ source, key, url, title, state, branch, plans, cause }) => ({
    source,
    key,
    url,
    title,
    state,
    ...(branch !== undefined && { branch }),
    ...(plans !== undefined && { plans }),
    ...(cause !== undefined && { cause }),
  }))
}

/**
 * The text a request's body carries for the item the plan `slug` was planned from, so its forge
 * links the item and closes it where it can; undefined when no taken item published that plan.
 * `source` is the configured source's adapter; no tracker call is made.
 * @throws {Error} Naming the first record that cannot be read or is invalid.
 */
async function itemReference(
  root: string,
  config: FactoryConfig,
  source: WorkSource,
  slug: string,
): Promise<string | undefined> {
  if (config.source === undefined) {
    return undefined
  }
  const records = await listIntakeRecords(root, config.source.kind)
  const record = records.find((candidate) => candidate.plans?.includes(slug))
  if (record === undefined) {
    return undefined
  }
  return source.reference({ key: record.key, title: record.title, body: "", url: record.url })
}

export type { IntakeStatusEntry }
export { intakeStatus, itemReference }
