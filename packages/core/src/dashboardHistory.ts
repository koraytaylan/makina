import { readdir } from "node:fs/promises"
import { join } from "node:path"
import { factoryDir } from "./checkpoint.ts"
import {
  MAX_CACHED_DOCUMENTS,
  type SummarySignatures,
  type startSummaryScan,
} from "./dashboardFiles.ts"
import type { DashboardPlan } from "./dashboardTypes.ts"
import { cacheableSignature, unlessMissing } from "./fsPath.ts"
import type { PlanDocument } from "./planDocument.ts"
import { PLAN_SCOPE_DOCUMENT, PLAN_STATUS_DOCUMENT } from "./planPaths.ts"
import type { PlanStatusRecord } from "./status.ts"

/** Keep the parsed inputs with the row so a new scan can judge dependencies without parsing either document again. */
interface PlanSummary {
  readonly plan: DashboardPlan
  readonly signatures: SummarySignatures
  readonly record?: PlanStatusRecord
  readonly needs?: Pick<PlanDocument, "dependsOn" | "dependencyIssues">
}

/** Interactive views and schedulers verify both documents on every hit. Only passive bands may defer that read. */
interface BandHistory {
  readonly root: string
  readonly since: number
  readonly plans: ReadonlyMap<string, PlanSummary>
}

const RECONCILE_MS = 30_000

/** A single listing proves absence for completed plans with no local state. Any other
 * entry (including a link or malformed name), or a failed probe, leaves the normal probes in charge. */
async function stateNames(root: string): Promise<Set<string> | undefined> {
  try {
    const entries = await unlessMissing(readdir(factoryDir(root)), [])
    return new Set(entries.map((name) => name.toLowerCase()))
  } catch {
    return undefined
  }
}

/** Never extend the reconciliation window on a hit, or carry a checkout's entries to another root. */
async function bandScan(root: string, now?: number, previous?: BandHistory) {
  if (now === undefined) {
    return
  }
  const warm =
    previous?.root === root && now >= previous.since && now - previous.since < RECONCILE_MS
  let names: Set<string> | undefined
  let prior: BandHistory | undefined
  if (warm && previous.plans.size > 0) {
    prior = previous
    names = await stateNames(root)
  }
  return {
    summary: (slug: string) => prior?.plans.get(slug),
    absent: (slug: string) => names !== undefined && !names.has(slug),
    finish: (summaries: readonly PlanSummary[], taskDetails?: ReadonlySet<string>): BandHistory => {
      const kept = new Map<string, PlanSummary>()
      for (const summary of summaries) {
        const { plan } = summary
        if (kept.size >= MAX_CACHED_DOCUMENTS) {
          break
        }
        if (
          !(plan.staged || plan.readError || plan.checkpointError || taskDetails?.has(plan.slug)) &&
          (plan.execution === "complete" ||
            (plan.execution === "not started" && plan.status === "completed"))
        ) {
          kept.set(plan.slug, summary)
        }
      }
      return { root, since: prior?.since ?? now, plans: kept }
    },
  }
}

/** The summary's own signatures bind its parsed inputs to the read, even when the documents are too large for the text cache. */
async function summaryUnchanged(
  dir: string,
  signatures: SummarySignatures,
  scan: ReturnType<typeof startSummaryScan>,
): Promise<boolean> {
  const matches = await Promise.all(
    ([PLAN_SCOPE_DOCUMENT, PLAN_STATUS_DOCUMENT] as const).map(async (name) => {
      const path = join(dir, name)
      const signature = signatures[name]
      if (signature === undefined || signature !== (await cacheableSignature(path))) {
        return false
      }
      const cached = scan.get(path)
      if (cached && cached.signature === signature) {
        scan.keep(path, cached)
      }
      return true
    }),
  )
  return matches.every(Boolean)
}

export type { BandHistory, PlanSummary }
export { bandScan, summaryUnchanged }
