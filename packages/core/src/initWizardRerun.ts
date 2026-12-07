/**
 * What a rerun of the `/makina-init` wizard adds to its questions: the one that asks which part of
 * the settings to change, what it keeps of the parts it does not ask about, and what it asks after
 * a check of the answers failed.
 */
import { excerpt } from "./excerpt.ts"
import type { InitAnswerKey, InitAnswers } from "./initAnswers.ts"
import { carriedAnswers, otherCurrentAnswers } from "./initCurrent.ts"
import { type InitCheck, pick, type Session } from "./initWizardAsk.ts"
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
  const change = await pick(session, {
    header: "Setup",
    question: `The settings now: ${describe(current)}. What would you like to change?`,
    choices: [
      { label: "Nothing, just check them", value: CHANGE_CHOICES.none },
      { label: "Where work comes from", value: CHANGE_CHOICES.source },
      { label: "How a finished plan is delivered", value: CHANGE_CHOICES.delivery },
      { label: "Land strategy, concurrency or models", value: CHANGE_CHOICES.other },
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

/** What a rerun keeps of the parts it was not asked about, once the source they follow is known. */
function keptAfterAsking(
  session: Session,
  current: InitAnswers,
  change: string,
): Partial<Record<InitAnswerKey, string>> {
  const { draft } = session
  const source = draft.source ?? "plans"
  const kept: Partial<Record<InitAnswerKey, string>> = { ...otherCurrentAnswers(current) }
  if (change === CHANGE_CHOICES.none || change === CHANGE_CHOICES.source) {
    Object.assign(kept, carriedAnswers(current, "delivery", source))
  }
  if (change === CHANGE_CHOICES.none) {
    Object.assign(kept, carriedAnswers(current, "source", source))
  }
  if (draft.source === current.source) {
    for (const key of UNASKED_SOURCE_ANSWERS) {
      kept[key] = current[key]
    }
  }
  if (draft.forge === current.forge && current.remote !== undefined) {
    kept.remote = current.remote
  }
  return kept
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

/** What a person decides after a failed check: save the answers anyway, change them, or stop. */
async function askAfterFailedCheck(
  session: Session,
  check: InitCheck,
): Promise<"save" | "change" | undefined> {
  const problems = excerpt(check.lines.join(" "), MAX_CHECK_QUESTION_CHARACTERS)
  const decision = await pick(session, {
    header: "Check",
    question: `The check did not pass: ${problems} What now?`,
    choices: [
      { label: "Change the answers", value: "change" },
      { label: "Save them anyway, I will fix it", value: "save" },
      { label: "Cancel, change nothing", value: "cancel" },
    ],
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
  describe,
  keepSettings,
  keptAfterAsking,
  keptBeforeAsking,
}
