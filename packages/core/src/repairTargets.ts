/** The host-owned repair scope fixed at admission: plans a free-text request names, spans or leaves interrupted. */
import { factoryStateSlugs, loadCheckpoint, PLANNING_BRANCH_PREFIX } from "./checkpoint.ts"
import { compareCodeUnits } from "./compare.ts"
import { TRAILING_REFERENCE_PUNCTUATION } from "./draftRepair.ts"
import { asRefusal, errorMessage } from "./errorMessage.ts"
import { tryRepositoryRoot } from "./gitRepository.ts"
import { numericSlugWordPattern, PLAN_NUMBER_WIDTH, planDirectoryPattern } from "./patterns.ts"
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

/** A number is never taken from a longer word, date, slug or decimal. */
const NUMBER = `0*\\d{1,${PLAN_NUMBER_WIDTH}}(?![\\w/]|\\.\\d)`
const NUMBER_SPAN = new RegExp(
  `^(${NUMBER})(?:\\s*(?:-|–|—|to|through|\\.\\.)\\s*(${NUMBER})|(` +
    String.raw`\s*\+|\s+(?:and|&)\s+(?:onwards?|later|up|beyond|above|higher)\b|\s+onwards?\b))?(?![-–—])`,
  "iu",
)
const LIST_CONTINUATION = /^(?:\s*,\s*|\s+(?:and|&)\s+)(?=\d)/iu
const INVALID_CONTINUATION = /^\s*(?:[-–—+\d/]|\.\.|,(?:\s*[,\d]|\s*$)|(?:or|to|through)\s+\d)/iu
const PLAN_KEYWORD = /\b(?<open>from\s+)?plans?\s+(?=\d)/giu
const LIST_PROSE = /^\s+\w/u
const BARE_LIST = /(?:^|,|\band\b)\s*\d+(?:[,\s]|$)/iu
const REPAIR_VERB = /^repair\s+/iu
const FROM = /^from\s+/iu
const ALL = /^all$/iu
const HAS_DIGIT = /\d/u
const SCOPE_SEPARATOR = /(?:^|\s)--(?:\s|$)/u

function ambiguousScope(): Error {
  const reason = "repair scope is unclear. Try 9, 9,10, 9-12 or all. Put instructions after --."
  return new Error(asRefusal(reason))
}

/** Only the text before a separate `--` may select published plans or a planning batch. */
function repairSelector(request: string): string {
  const [selector] = request.trim().split(SCOPE_SEPARATOR, 1)
  if (!selector && SCOPE_SEPARATOR.test(request)) {
    throw ambiguousScope()
  }
  return selector.trim()
}

function numberList(text: string, open: boolean) {
  const spans: PlanNumberSpan[] = []
  let rest = text
  while (true) {
    const match = NUMBER_SPAN.exec(rest)
    if (!match) {
      return
    }
    const [, value, end, onwards] = match
    const from = Number(value)
    if (!end && (open || onwards)) {
      spans.push({ from })
    } else {
      spans.push({ from, to: Number(end ?? value) })
    }
    rest = rest.slice(match[0].length)
    const next = LIST_CONTINUATION.exec(rest)
    if (!next) {
      return { spans, rest }
    }
    rest = rest.slice(next[0].length)
  }
}

/** Bare numbers and open ranges require a whole selector. In prose only an explicit plan keyword introduces numbers. */
function numericRepairSpans(text: string): PlanNumberSpan[] {
  const bare = text.replace(REPAIR_VERB, "")
  const numbers = numberList(bare.replace(FROM, ""), FROM.test(bare))
  if (numbers?.rest === "") {
    return numbers.spans
  }
  const spans: PlanNumberSpan[] = []
  for (const match of text.matchAll(PLAN_KEYWORD)) {
    const rest = text.slice(match.index + match[0].length)
    const parsed = numberList(rest, Boolean(match[1]))
    if (parsed) {
      if (
        INVALID_CONTINUATION.test(parsed.rest) ||
        (parsed.spans.length > 1 && LIST_PROSE.test(parsed.rest))
      ) {
        throw ambiguousScope()
      }
      spans.push(...parsed.spans)
    } else if (namedRepairPlans(rest.split(PLAN_REFERENCE_SEPARATORS, 1)[0]).length === 0) {
      throw ambiguousScope()
    }
  }
  if (numbers && spans.length > 0 && !FROM.test(bare)) {
    throw ambiguousScope()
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
 * Fix the mandatory published plans before any role starts. Unnumbered free text keeps
 * the interrupted-run default. Ambiguous selectors never fall back to that default.
 */
async function repairRequiredTargets(root: string, instructions: string): Promise<string[]> {
  const selector = repairSelector(instructions)
  const named = namedRepairPlans(selector)
  const spans = numericRepairSpans(selector)
  if (named.length > 0 && spans.length === 0 && BARE_LIST.test(selector)) {
    throw ambiguousScope()
  }
  if (named.length === 0 && spans.length === 0) {
    const all = ALL.test(selector)
    if (!all && (HAS_DIGIT.test(selector) || SCOPE_SEPARATOR.test(instructions))) {
      throw ambiguousScope()
    }
    const interrupted = await interruptedPlans(root)
    if (all && interrupted.length === 0) {
      throw new Error(asRefusal("repair scope 'all' has no unfinished run"))
    }
    return interrupted
  }
  const numbered = await numberedPlans(root, spans)
  return publishedRepairTargets(root, [...numbered, ...named])
}

/**
 * The host-owned scope of a repair that already knows its plans, such as an automatic repair of
 * a failed run, whose request quotes reviewer and provider text that is never read for plans.
 * @throws {Error} When a plan is not published under docs/plans.
 */
async function publishedRepairTargets(root: string, slugs: readonly string[]): Promise<string[]> {
  const targets = [...new Set(slugs)]
  await forEachSequentially(targets, async (slug) => {
    await resolvePlanDir(root, planRecordDir(slug)).catch((error: unknown) => {
      throw new Error(
        `refused: repair names plan ${slug}, which is not a published plan under ${PLAN_RECORDS_ROOT}: ${errorMessage(error)}`,
        { cause: error },
      )
    })
  })
  return targets
}

/** Every number in a closed range must exist exactly once. An open range takes the published plans from its start. */
async function numberedPlans(root: string, spans: readonly PlanNumberSpan[]): Promise<string[]> {
  if (spans.length === 0) {
    return []
  }
  const published = Map.groupBy(await existingPlans(root), parsePlanNumber)
  const missing = missingNumber(published, spans)
  if (missing) {
    const { span, number } = missing
    const hint = await batchReferenceHint(root, [span])
    throw new Error(
      asRefusal(
        `repair names plans ${describeSpan(span)}, but no published plan under ${PLAN_RECORDS_ROOT} matches${hint} (missing plan ${number})`,
      ),
    )
  }
  const targets: string[] = []
  for (const [number, names] of published) {
    if (number !== undefined && inSpans(number, spans)) {
      if (names.length > 1) {
        throw new Error(asRefusal(`repair plan number ${number} is ambiguous: ${names.join(", ")}`))
      }
      targets.push(...names)
    }
  }
  return targets
}

function missingNumber(
  published: ReadonlyMap<number | undefined, string[]>,
  spans: readonly PlanNumberSpan[],
): { span: PlanNumberSpan; number: number } | undefined {
  for (const span of spans) {
    if (span.to !== undefined && span.to < span.from) {
      throw new Error(asRefusal(`repair names an empty plan range ${describeSpan(span)}`))
    }
    for (let number = span.from; number <= (span.to ?? span.from); number += 1) {
      if (!published.has(number)) {
        return { span, number }
      }
    }
  }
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
  repairSelector,
}
