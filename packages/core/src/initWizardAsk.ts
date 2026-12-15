/**
 * What every question of the `/makina-init` wizard is asked with: the port a host's dialogs answer
 * through, the session the steps share, and the primitives that ask for an option, a variable's
 * name or a typed text, each asked again with the reason when a typed answer cannot be a setting.
 */
import { environmentName, serviceUrl } from "./configTable.ts"
import { errorMessage } from "./errorMessage.ts"
import { codePointPrefix, excerpt } from "./excerpt.ts"
import type { InitAnswerKey, InitAnswers } from "./initAnswers.ts"
import { sectionOf } from "./initCurrent.ts"
import {
  MAX_DECISION_OPTION_CHARACTERS,
  MAX_DECISION_QUESTION_CHARACTERS,
  type PlanningQuestion,
} from "./planningQuestion.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"
import type { ForgeKind } from "./types.ts"

/** The port a host's dialogs answer through: one text per question, or undefined once dismissed. */
type InitAsk = (
  questions: readonly PlanningQuestion[],
  signal: AbortSignal,
) => Promise<readonly string[] | undefined>

/** What a check of the settings found: whether every service answered, and what it said, a line each. */
interface InitCheck {
  readonly ok: boolean
  readonly lines: readonly string[]
}

/** What the wizard knows of the repository and the host before it asks. */
interface InitWizardContext {
  /** What the settings already state, offered as the default of every question; absent for a folder with no settings. */
  readonly current?: InitAnswers | undefined
  /** Whether the plan guide is already in the repository, so it is not offered again. */
  readonly guideExists?: boolean | undefined
  /** Proves answers against the services they name; absent, nothing is checked. */
  readonly check?: ((answers: InitAnswers) => Promise<InitCheck>) | undefined
  /** The forge the repository's remote is on, when its host names one. */
  readonly remoteForge?: ForgeKind | undefined
}

/** The wizard's answers so far, filled in step by step. */
type Draft = Partial<Record<keyof InitAnswers, string>>

/** The state every step reads: the port, the abort signal and what the wizard was told. */
interface Session {
  readonly ask: InitAsk
  readonly signal: AbortSignal
  readonly context: InitWizardContext
  readonly draft: Draft
}

/** One option of a question and the answer it stands for. */
interface Choice {
  readonly label: string
  readonly value: string
}

/** One question: its chip, its text and its options. */
interface Prompt {
  readonly header: string
  readonly question: string
  readonly choices: readonly Choice[]
  /** The answer the settings already state: it is offered first, and kept when chosen. */
  readonly current?: string | undefined
}

/** What a question came to: an option's value or typed text. */
interface Picked {
  readonly value: string
  readonly typed: boolean
}

/** How often a typed answer that cannot be a setting is asked again before the wizard gives up. */
const MAX_TYPED_ATTEMPTS = 3

/** The settings' own refusals begin with this; a person in a dialog reads only the reason. */
const SETTINGS_PREFIX = "factory.toml: "

/** The option the dialog recommends is the first. */
const RECOMMENDED_INDEX = 0

/** The most options a dialog holds. */
const MAX_CHOICES = 4

/** The label of the option that ends the setup, offered beside an example of a typed answer. */
const CANCEL_LABEL = "Cancel setup"

/** A whole number of at least one. */
const POSITIVE_INTEGER = /^[1-9]\d*$/u

/**
 * Asks one question and says which option, or what text, answered it; undefined when it was
 * dismissed or the answer was blank.
 */
async function pick(session: Session, prompt: Prompt): Promise<Picked | undefined> {
  const choices = withCurrent(prompt.choices, prompt.current)
  const answers = await session.ask(
    [
      {
        question: prompt.question,
        header: prompt.header,
        options: choices.map((choice) => choice.label),
        recommended: RECOMMENDED_INDEX,
      },
    ],
    session.signal,
  )
  const answer = answers?.[0]?.trim()
  if (answer === undefined || answer === "") {
    return undefined
  }
  const chosen = choices.find((choice) => choice.label.trim() === answer)
  if (chosen === undefined) {
    return { value: answer, typed: true }
  }
  return { value: chosen.value, typed: false }
}

/** The reason shown when typed text matches no listed option of a fixed-choice question. */
const INVALID_CHOICE = "Choose one of the listed options"

/**
 * Asks a closed-set question until the person picks an offered option (or types its exact value or
 * label) or spends the attempts; unknown typed text is rejected rather than silently coerced.
 */
function pickChoice(session: Session, prompt: Prompt): Promise<Picked | undefined> {
  const choices = withCurrent(prompt.choices, prompt.current)
  const matched = (value: string) =>
    choices.find((choice) => choice.value === value || choice.label.trim() === value)
  return pickValid(session, prompt, (value) => {
    if (matched(value) !== undefined) {
      return
    }
    return INVALID_CHOICE
  }).then((chosen) => {
    if (chosen === undefined) {
      return
    }
    return { value: matched(chosen)?.value ?? chosen, typed: false }
  })
}

/** What the option that keeps a current answer begins with. */
const KEEP_PREFIX = "Keep "

/** The option that keeps an empty current answer, such as a source with no label. */
const KEEP_NONE_LABEL = `${KEEP_PREFIX}none`

/** The option that keeps `current`: its text, cut to a dialog's option bound, while its value stays whole. */
function keepChoice(current: string): Choice {
  if (current === "") {
    return { label: KEEP_NONE_LABEL, value: current }
  }
  return {
    label: `${KEEP_PREFIX}${excerpt(current, MAX_DECISION_OPTION_CHARACTERS - KEEP_PREFIX.length)}`,
    value: current,
  }
}

/**
 * The options with the current answer first, marked as current when it is one of them and added as an
 * option to keep otherwise, so a rerun's default is one choice away; a dialog's room is never exceeded.
 */
function withCurrent(choices: readonly Choice[], current: string | undefined): readonly Choice[] {
  if (current === undefined) {
    return choices
  }
  const index = choices.findIndex((choice) => choice.value === current)
  const found = choices[index]
  if (found !== undefined) {
    const others = choices.filter((_choice, position) => position !== index)
    return [{ label: `${found.label} (current)`, value: found.value }, ...others].slice(
      0,
      MAX_CHOICES,
    )
  }
  return [keepChoice(current), ...choices].slice(0, MAX_CHOICES)
}

/**
 * The answer the settings state for `key`, when it still applies to the answers given so far: a
 * source's own setting only to the same source, and a delivery's only to the same forge.
 */
function currentFor(session: Session, key: InitAnswerKey): string | undefined {
  const { current } = session.context
  if (current === undefined) {
    return undefined
  }
  const { draft } = session
  const section = sectionOf(key, draft.source ?? "plans")
  if (section === "source" && draft.source !== current.source) {
    return undefined
  }
  if (
    section === "delivery" &&
    key !== "delivery" &&
    key !== "forge" &&
    draft.forge !== current.forge
  ) {
    return undefined
  }
  return current[key]
}

/** An option whose answer is its own text. */
function plain(label: string): Choice {
  return { label, value: label }
}

/** The reason a setting's own validator refused, in a person's words, or undefined when it accepts. */
function refusalOfSetting(check: () => unknown): string | undefined {
  try {
    check()
  } catch (error) {
    return errorMessage(error).replace(SETTINGS_PREFIX, "")
  }
  return undefined
}

/**
 * Asks until the answer passes `validate` or the attempts are spent; a refusal is put in front of
 * the question each time it is asked again. Picking the current setting keeps it, and picking
 * `Cancel setup` ends the question.
 */
function pickValid(
  session: Session,
  prompt: Prompt,
  validate: (value: string) => string | undefined,
): Promise<string | undefined> {
  let asked = prompt.question
  return repeatSequentially<string | undefined>(async (attempt) => {
    if (attempt >= MAX_TYPED_ATTEMPTS) {
      return
    }
    const answer = await pick(session, { ...prompt, question: asked })
    if (answer === undefined || (!answer.typed && answer.value === CANCEL_LABEL)) {
      return
    }
    // The setting the file already holds is kept as it is.
    if (!answer.typed && answer.value === prompt.current) {
      return answer.value
    }
    const problem = validate(answer.value)
    if (problem === undefined) {
      return answer.value
    }
    asked = codePointPrefix(`${problem}. ${prompt.question}`, MAX_DECISION_QUESTION_CHARACTERS)
    return REPEAT
  })
}

/**
 * A question whose answer is an environment variable's name or, among `sources`, a place the token
 * is read from instead; those options come last, so a variable stays the recommended answer.
 */
function askVariable(
  session: Session,
  prompt: { header: string; question: string; current?: string | undefined },
  suggestions: readonly string[],
  sources: readonly Choice[] = [],
): Promise<string | undefined> {
  const { header, question, current } = prompt
  const sourceChoices = sources.slice(0, MAX_CHOICES)
  const availableSuggestions = Math.max(0, MAX_CHOICES - sourceChoices.length)
  const keptWithoutReserve = suggestions.slice(0, availableSuggestions)
  let reserveCurrent = 0
  if (
    current !== undefined &&
    !sourceChoices.some((source) => source.value === current) &&
    !keptWithoutReserve.includes(current)
  ) {
    reserveCurrent = 1
  }
  const maxSuggestions = Math.max(0, availableSuggestions - reserveCurrent)
  const keptSuggestions = suggestions.slice(0, maxSuggestions)
  const choices = [...keptSuggestions.map(plain), ...sourceChoices]
  return pickValid(session, { header, question, choices, current }, (value) => {
    if (sources.some((source) => source.value === value)) {
      return
    }
    return refusalOfSetting(() => environmentName(value, "the variable", "token"))
  })
}

/** The question of a typed text, with an example the person replaces under Other. */
interface TextPrompt {
  readonly header: string
  readonly question: string
  readonly example: string
  readonly current?: string | undefined
}

/** A question whose answer is typed text: `example` is offered, and the person types their own. */
function askText(
  session: Session,
  prompt: TextPrompt,
  validate: (value: string) => string | undefined,
): Promise<string | undefined> {
  const question = `${prompt.question} Type yours under Other.`
  const choices = [plain(prompt.example), plain(CANCEL_LABEL)]
  const { header, current } = prompt
  return pickValid(session, { header, question, choices, current }, validate)
}

function notBlank(value: string): string | undefined {
  if (value.trim() === "") {
    return "That answer is blank"
  }
  return undefined
}

function address(value: string): string | undefined {
  return refusalOfSetting(() => serviceUrl(value, "the address"))
}

function wholeNumber(value: string): string | undefined {
  if (POSITIVE_INTEGER.test(value)) {
    return undefined
  }
  return "A whole number of at least 1 is needed"
}

export type { Choice, InitAsk, InitCheck, InitWizardContext, Session }
export {
  address,
  askText,
  askVariable,
  currentFor,
  notBlank,
  pick,
  pickChoice,
  pickValid,
  plain,
  wholeNumber,
}
