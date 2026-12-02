/** The host-owned repair scope fixed at admission: plans a free-text request names, spans or leaves interrupted. */
import { factoryStateSlugs, loadCheckpoint, PLANNING_BRANCH_PREFIX } from "./checkpoint.ts"
import { compareCodeUnits } from "./compare.ts"
import { TRAILING_REFERENCE_PUNCTUATION } from "./draftRepair.ts"
import { errorMessage } from "./errorMessage.ts"
import { tryRepositoryRoot } from "./gitRepository.ts"
import { numericSlugWordPattern, planDirectoryPattern } from "./patterns.ts"
import { existingPlans, parsePlanNumber } from "./planNumbers.ts"
import { listPlanningRecords } from "./planningRecords.ts"
import { PLAN_RECORDS_ROOT, planRecordDir } from "./planPaths.ts"
import { resolvePlanDir } from "./resolvePlanDir.ts"
import { inReviewRefusal } from "./runInReview.ts"
import { forEachSequentially } from "./sequential.ts"

/** Separates free-text request words; plan slugs never contain these characters. */
const PLAN_REFERENCE_SEPARATORS = /[\s,;:()[\]{}<>"'`]+/u
/** A path naming a plan record directory, such as `./docs/plans/<slug>/PLAN.md`. */
const PLAN_RECORD_REFERENCE = new RegExp(`(?:^|/)${RegExp.escape(PLAN_RECORDS_ROOT)}/([^/]+)`, "u")

/**
 * Plan slugs a free-text repair request names explicitly, as bare slugs or record
 * paths. An all-numeric slug-shaped word such as a date is never bound from free
 * text, though an explicit `docs/plans/<slug>` record path still binds it.
 */
function namedRepairPlans(instructions: string): string[] {
  const slugs = instructions.split(PLAN_REFERENCE_SEPARATORS).flatMap((word) => {
    const token = word.replace(TRAILING_REFERENCE_PUNCTUATION, "")
    const record = PLAN_RECORD_REFERENCE.exec(token)?.[1]
    const slug = (record ?? token.split("/")[0] ?? "").replace(TRAILING_REFERENCE_PUNCTUATION, "")
    if (!planDirectoryPattern.test(slug)) {
      return []
    }
    if (record === undefined && numericSlugWordPattern.test(slug)) {
      return []
    }
    return [slug]
  })
  return [...new Set(slugs)]
}

/** An inclusive span of plan numbers; a span without `to` runs to the highest published plan. */
interface PlanNumberSpan {
  from: number
  to?: number
}

/** `9 and onwards`, `9+`, `9 onward`: a span open at the top. */
const OPEN_PLAN_NUMBER_SPAN =
  /(?<![\w.-])(?<from>\d{1,4})(?:\s*\+|\s+(?:and|&)\s+(?:onwards?|later|up|beyond|above|higher)\b|\s+onwards?\b)/gu
/** `from 9`, `from plan 9`: the same open span, spelled as a start point. */
const FROM_PLAN_NUMBER = /\bfrom\s+(?:plans?\s+)?(?<from>\d{1,4})\b/gu
/** `plans 9-12`, `plan 9 to 12`: a bounded span; the plan keyword keeps dates out. */
const BOUNDED_PLAN_NUMBERS =
  /\bplans?\s+(?<from>\d{1,4})\s*(?:-|–|—|to|through|\.\.)\s*(?<to>\d{1,4})\b/gu
/** `plan 9`, `plans 9`: one plan number. */
const SINGLE_PLAN_NUMBER = /\bplans?\s+(?<number>\d{1,4})\b/gu

/**
 * The numeric plan spans a free-text repair request names. Dates, slugs and
 * bare numbers without a plan keyword are not spans, so they never bind plans.
 */
function numericRepairSpans(instructions: string): PlanNumberSpan[] {
  const spans: PlanNumberSpan[] = []
  for (const [, from, to] of instructions.matchAll(BOUNDED_PLAN_NUMBERS)) {
    spans.push({ from: Number(from), to: Number(to) })
  }
  for (const [, from] of instructions.matchAll(OPEN_PLAN_NUMBER_SPAN)) {
    spans.push({ from: Number(from) })
  }
  for (const [, from] of instructions.matchAll(FROM_PLAN_NUMBER)) {
    spans.push({ from: Number(from) })
  }
  for (const [, number] of instructions.matchAll(SINGLE_PLAN_NUMBER)) {
    spans.push({ from: Number(number), to: Number(number) })
  }
  return spans
}

/** Whether a plan number lies inside any span. */
function inSpans(number: number, spans: readonly PlanNumberSpan[]): boolean {
  return spans.some((span) => number >= span.from && (span.to === undefined || number <= span.to))
}

function describeSpan(span: PlanNumberSpan): string {
  if (span.to === undefined) {
    return `${span.from} and onwards`
  }
  if (span.to === span.from) {
    return `${span.from}`
  }
  return `${span.from}-${span.to}`
}

/** Longest list of planning references a refusal names, so a large batch keeps the message readable. */
const MAX_BATCH_REFERENCES = 4

/**
 * The `planning:<branch>/<plan>` references of unapproved batch plans a numbered request names,
 * or empty when no unapproved batch holds such a plan.
 */
async function batchReferenceHint(root: string, spans: readonly PlanNumberSpan[]): Promise<string> {
  // A root outside Git holds no planning batches, and listing them needs Git.
  if ((await tryRepositoryRoot(root)) === undefined) {
    return ""
  }
  const references: string[] = []
  for (const record of await listPlanningRecords(root)) {
    if (record.approvedOid === undefined) {
      const branch = record.branch.slice(PLANNING_BRANCH_PREFIX.length)
      for (const brief of record.plans) {
        const number = parsePlanNumber(brief.slug)
        if (number !== undefined && inSpans(number, spans)) {
          references.push(`planning:${branch}/${brief.slug}`)
        }
      }
    }
  }
  if (references.length === 0) {
    return ""
  }
  const named = references.slice(0, MAX_BATCH_REFERENCES).join(", ")
  return `; those plans are in unapproved planning batches, so repair them by reference: ${named}`
}

/**
 * The host-owned repair scope, fixed at admission: every plan the request names
 * explicitly, or, when it names none, every published plan with an unlanded saved
 * run (including active or unreadable ones, so their verification fails closed).
 * Decimal plan numbers and all-numeric words such as dates in free text are too
 * ambiguous to bind and are not targets.
 * @throws {Error} When the request names a plan that does not exist under docs/plans.
 */
async function repairRequiredTargets(root: string, instructions: string): Promise<string[]> {
  const named = namedRepairPlans(instructions)
  const spans = numericRepairSpans(instructions)
  if (named.length === 0 && spans.length === 0) {
    return interruptedPlans(root)
  }
  const empty = spans.find((span) => span.to !== undefined && span.to < span.from)
  if (empty) {
    throw new Error(`refused: repair names an empty plan range ${describeSpan(empty)}`)
  }
  // A numbered request binds every published plan it spans, and refuses rather than binding none.
  const numbered = await numberedPlans(root, spans)
  if (spans.length > 0 && numbered.length === 0) {
    throw new Error(
      `refused: repair names plans ${spans.map(describeSpan).join(", ")}, but no published plan under ${PLAN_RECORDS_ROOT} matches${await batchReferenceHint(root, spans)}`,
    )
  }
  await requirePublishedPlans(root, named)
  return [...new Set([...numbered, ...named])]
}

/**
 * The host-owned scope of a repair that already knows its plans, such as an automatic repair of
 * a failed run, whose request quotes reviewer and provider text that is never read for plans.
 * @throws {Error} When a plan is not published under docs/plans.
 */
async function publishedRepairTargets(root: string, slugs: readonly string[]): Promise<string[]> {
  await requirePublishedPlans(root, slugs)
  return [...new Set(slugs)]
}

async function requirePublishedPlans(root: string, slugs: readonly string[]): Promise<void> {
  await forEachSequentially(slugs, async (slug) => {
    await resolvePlanDir(root, planRecordDir(slug)).catch((error: unknown) => {
      throw new Error(
        `refused: repair names plan ${slug}, which is not a published plan under ${PLAN_RECORDS_ROOT}: ${errorMessage(error)}`,
        { cause: error },
      )
    })
  })
}

/** Published plans whose number lies inside a span, in directory order. */
async function numberedPlans(root: string, spans: readonly PlanNumberSpan[]): Promise<string[]> {
  if (spans.length === 0) {
    return []
  }
  return (await existingPlans(root)).filter((name) => {
    const number = parsePlanNumber(name)
    return number !== undefined && inSpans(number, spans)
  })
}

async function interruptedPlans(root: string): Promise<string[]> {
  const slugs = (await factoryStateSlugs(root))
    .filter((slug) => planDirectoryPattern.test(slug))
    .sort(compareCodeUnits)
  const required = await Promise.all(
    slugs.map(async (slug) => {
      const published = await resolvePlanDir(root, planRecordDir(slug)).then(
        () => true,
        () => false,
      )
      if (!published) {
        return false
      }
      // Malformed state is still a required target: its verification must fail closed.
      const checkpoint = await loadCheckpoint(root, slug).catch(() => null)
      // A run in review is not interrupted: its request awaits a merge, which no repair settles.
      return (
        checkpoint !== undefined && checkpoint?.phase !== "landed" && checkpoint?.phase !== "review"
      )
    }),
  )
  return slugs.filter((_, index) => required[index])
}

/**
 * Refuse a repair whose targets include a run in review, naming the request it awaits: a repair
 * needs a failed or stopped run, and no repair settles a request. An unreadable checkpoint is left
 * to the repair's own verification, which fails closed on it.
 * @throws {Error} The refusal of the first target in review.
 */
async function refuseTargetsInReview(root: string, targets: readonly string[]): Promise<void> {
  await forEachSequentially(targets, async (slug) => {
    const checkpoint = await loadCheckpoint(root, slug).catch(() => undefined)
    const refusal = checkpoint && inReviewRefusal(checkpoint, "a repair")
    if (refusal !== undefined) {
      throw new Error(refusal)
    }
  })
}

export {
  namedRepairPlans,
  numericRepairSpans,
  publishedRepairTargets,
  refuseTargetsInReview,
  repairRequiredTargets,
}
