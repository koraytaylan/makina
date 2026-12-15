/**
 * What a rerun of the `/makina-init` wizard adds to its questions: the one that asks which part of
 * the settings to change, what it keeps of the parts it does not ask about (as a rerun with flags
 * keeps what they do not state), and what it asks after a check of the answers failed.
 */
import { azureDeliveryAnswers } from "./configInitDelivery.ts"
import { excerpt } from "./excerpt.ts"
import type { InitAnswerKey, InitAnswers } from "./initAnswers.ts"
import {
  AZURE_DELIVERY_KEYS,
  type InitSection,
  otherCurrentAnswers,
  sectionOf,
} from "./initCurrent.ts"
import { type InitCheck, pickChoice, type Session } from "./initWizardAsk.ts"
import { SERVICE_NAMES } from "./initWizardServices.ts"
import type { ForgeKind } from "./types.ts"

/** The most characters of a failed check a question repeats. */
const MAX_CHECK_QUESTION_CHARACTERS = 300

/** The answers a wizard of a rerun never asks, which are kept when the part they belong to is asked again. */
const UNASKED_SOURCE_ANSWERS = [
  "assignee",
  "milestone",
  "started",
  "done",
] as const satisfies readonly InitAnswerKey[]

/** The answers about where a source's issues are that its questions never ask, kept when the same source is asked again. */
const UNASKED_LOCATION_ANSWERS: Readonly<Record<string, readonly InitAnswerKey[]>> = {
  github: ["repository"],
  gitlab: ["project"],
}

/** What a rerun's first question can name: a part to change, or nothing. */
const CHANGE_CHOICES = {
  none: "none",
  source: "source",
  delivery: "delivery",
  other: "other",
} as const

/** One answer of a rerun's first question. */
type ChangeChoice = (typeof CHANGE_CHOICES)[keyof typeof CHANGE_CHOICES]

/** The settings in a sentence: where work comes from, how a plan is delivered and how many tasks run at once. */
function describe(answers: InitAnswers): string {
  const source =
    SERVICE_NAMES[answers.source as keyof typeof SERVICE_NAMES] ?? "plans in the repository"
  const parts = [`work from ${source}`]
  if (answers.delivery === "pull_request") {
    parts.push(
      `delivered as a request on ${SERVICE_NAMES[answers.forge as ForgeKind] ?? "a forge"}`,
    )
  } else {
    parts.push("landed locally")
  }
  parts.push(`${answers.concurrency ?? "1"} task(s) at once`)
  if (answers.source === "plans" && answers.guide === "no") {
    parts.push("nothing committed")
  }
  return parts.join("; ")
}

/** The part of a rerun's settings a person wants to change, or undefined when the question is dismissed. */
async function askWhatToChange(
  session: Session,
  current: InitAnswers,
): Promise<ChangeChoice | undefined> {
  const change = await pickChoice(session, {
    header: "Setup",
    question: `The settings now: ${describe(current)}. What would you like to change?`,
    choices: [
      { label: "Nothing, just check them", value: CHANGE_CHOICES.none },
      { label: "Where work comes from", value: CHANGE_CHOICES.source },
      { label: "How a finished plan is delivered", value: CHANGE_CHOICES.delivery },
      { label: "Land strategy or concurrency", value: CHANGE_CHOICES.other },
    ],
  })
  return Object.values(CHANGE_CHOICES).find((choice) => choice === change?.value)
}

/** What a rerun keeps of its settings before a change: the parts it does not ask about. */
function keptBeforeAsking(
  current: InitAnswers,
  change: string,
): Partial<Record<InitAnswerKey, string>> {
  const { source = "plans" } = current
  const others = otherCurrentAnswers(current)
  if (change === CHANGE_CHOICES.delivery) {
    return { ...carriedAnswers(current, "source", source), ...others }
  }
  if (change === CHANGE_CHOICES.other) {
    return {
      ...carriedAnswers(current, "source", source),
      ...carriedAnswers(current, "delivery", source),
    }
  }
  return {}
}

/**
 * When a source change detaches a kept pull-request delivery from its previous source before that
 * forge's table was persisted (e.g. a first-time retry), carry the source's token and address into
 * the delivery forge answers so writing settings does not fail with `--forge-token-env is needed`.
 */
function carryDetachedForgeTable(input: {
  readonly current: InitAnswers
  readonly kept: Partial<Record<InitAnswerKey, string>>
  readonly source: string
  readonly baseline: InitAnswers | undefined
}): void {
  const { current, kept, source, baseline } = input
  if (
    kept.delivery !== "pull_request" ||
    kept.forge === undefined ||
    kept.forge === source ||
    kept["forge-token-env"] !== undefined ||
    current.forge !== current.source ||
    current["token-env"] === undefined
  ) {
    return
  }
  if (baseline !== undefined && (baseline.source === kept.forge || baseline.forge === kept.forge)) {
    return
  }
  kept["forge-token-env"] = current["token-env"]
  if (kept.forge !== "azure") {
    if (current["api-url"] !== undefined) {
      kept["forge-api-url"] = current["api-url"]
    }
    return
  }
  for (const key of azureDeliveryAnswers(source)) {
    if (kept[key] === undefined && current[key] !== undefined) {
      kept[key] = current[key]
    }
  }
}

/** What a rerun keeps of the parts it was not asked about, once the source they follow is known. */
function keptAfterAsking(
  session: Session,
  current: InitAnswers,
  change: string,
  baseline?: InitAnswers,
): Partial<Record<InitAnswerKey, string>> {
  const { draft } = session
  const source = draft.source ?? current.source ?? "plans"
  const kept: Partial<Record<InitAnswerKey, string>> = { ...otherCurrentAnswers(current) }
  if (change === CHANGE_CHOICES.none || change === CHANGE_CHOICES.source) {
    Object.assign(kept, carriedAnswers(current, "delivery", source))
  }
  if (change === CHANGE_CHOICES.none) {
    Object.assign(kept, carriedAnswers(current, "source", source))
  }
  if (draft.source === current.source) {
    for (const key of [...UNASKED_SOURCE_ANSWERS, ...(UNASKED_LOCATION_ANSWERS[source] ?? [])]) {
      kept[key] = current[key]
    }
  }
  if (draft.forge === current.forge && current.remote !== undefined) {
    kept.remote = current.remote
  }
  if (change === CHANGE_CHOICES.source) {
    carryDetachedForgeTable({ current, kept, source, baseline })
  }
  // A guide answered in an earlier round stays answered.
  kept.guide = current.guide
  return kept
}

/** The answers of a delivery that its forge's table holds, besides those that say how the request is opened. */
const FORGE_TABLE_KEYS = [
  "forge-token-env",
  "forge-api-url",
  ...AZURE_DELIVERY_KEYS,
] as const satisfies readonly InitAnswerKey[]

/**
 * Whether a delivery that is kept carries the answers of its forge's table once `source` is the work's
 * source. It does not when the file names no forge, or names the old source's own service and the
 * source moves: that table is left as written. A forge token or address is not carried for a delivery
 * to the source's own forge, which uses the source's token and address, and an Azure DevOps location
 * only when the delivery reads it beside that source.
 */
function carriesForgeAnswer(current: InitAnswers, key: InitAnswerKey, source: string): boolean {
  const { forge } = current
  const from = current.source ?? "plans"
  if (forge === undefined || (forge === from && source !== from)) {
    return false
  }
  if (key === "forge-token-env" || key === "forge-api-url") {
    return forge !== source
  }
  return (azureDeliveryAnswers(source) as readonly string[]).includes(key)
}

/**
 * The answers of `current` that belong to `section` of the settings they were read from, kept when
 * that part is not changed and `source` is the work's source.
 */
function carriedAnswers(current: InitAnswers, section: InitSection, source: string): InitAnswers {
  const carried: Partial<Record<InitAnswerKey, string>> = {}
  const from = current.source ?? "plans"
  for (const [key, value] of Object.entries(current) as [InitAnswerKey, string][]) {
    const forgeTable =
      section === "delivery" && (FORGE_TABLE_KEYS as readonly string[]).includes(key)
    if (
      sectionOf(key, from) === section &&
      (!forgeTable || carriesForgeAnswer(current, key, source))
    ) {
      carried[key] = value
    }
  }
  return carried
}

/** Whether `value` is an answer, so a kept setting that is not there is left out. */
function isAnswered(entry: [string, string | undefined]): entry is [string, string] {
  return entry[1] !== undefined
}

/** Fills the draft with the settings a rerun keeps, never over an answer just given. */
function keepSettings(session: Session, kept: Partial<Record<InitAnswerKey, string>>): void {
  for (const [key, value] of Object.entries(kept).filter(isAnswered)) {
    session.draft[key as InitAnswerKey] ??= value
  }
}

/** The option that sends a person back to change the answers after a failed check. */
const CHANGE_CHOICE = { label: "Change the answers", value: "change" }

/** What a person decides after a failed check: save the answers anyway, change them when `canChange`, or stop. */
async function askAfterFailedCheck(
  session: Session,
  check: InitCheck,
  canChange: boolean,
): Promise<"save" | "change" | undefined> {
  const problems = excerpt(check.lines.join(" "), MAX_CHECK_QUESTION_CHARACTERS)
  const choices = [
    { label: "Save them anyway, I will fix it", value: "save" },
    { label: "Cancel, change nothing", value: "cancel" },
  ]
  if (canChange) {
    choices.unshift(CHANGE_CHOICE)
  }
  const decision = await pickChoice(session, {
    header: "Check",
    question: `The check did not pass: ${problems} What now?`,
    choices,
  })
  if (decision?.value === "save" || decision?.value === "change") {
    return decision.value
  }
  return undefined
}

export type { ChangeChoice }
export {
  askAfterFailedCheck,
  askWhatToChange,
  CHANGE_CHOICES,
  carriedAnswers,
  describe,
  keepSettings,
  keptAfterAsking,
  keptBeforeAsking,
}
