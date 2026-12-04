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

/** The tracker item a plan was planned from, as its intake record names it. */
type PlanItem = Pick<IntakeRecord, "source" | "key" | "url" | "title">

/**
 * The item the plan `slug` was planned from: the taken item of the configured source whose approved
 * batch published that plan, or undefined when there is none. Only the intake records are read: no
 * tracker is asked and no token is read.
 * @throws {Error} Naming the first record that cannot be read or is invalid.
 */
async function planItem(
  root: string,
  config: FactoryConfig,
  slug: string,
): Promise<PlanItem | undefined> {
  if (config.source === undefined) {
    return undefined
  }
  const records = await listIntakeRecords(root, config.source.kind)
  const record = records.find((candidate) => candidate.plans?.includes(slug))
  if (record === undefined) {
    return undefined
  }
  const { source, key, url, title } = record
  return { source, key, url, title }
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
  const item = await planItem(root, config, slug)
  if (item === undefined) {
    return undefined
  }
  return source.reference({ key: item.key, title: item.title, body: "", url: item.url })
}

export type { IntakeStatusEntry, PlanItem }
export { intakeStatus, itemReference, planItem }
