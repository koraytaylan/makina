/**
 * What every question of the `/makina-init` wizard is asked with: the port a host's dialogs answer
 * through, the session the steps share, and the primitives that ask for an option, a variable's
 * name or a typed text, each asked again with the reason when a typed answer cannot be a setting.
 */
import { environmentName, serviceUrl } from "./configTable.ts"
import { errorMessage } from "./errorMessage.ts"
import type { InitAnswers } from "./initAnswers.ts"
import type { PlanningQuestion } from "./planningQuestion.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"
import type { ForgeKind } from "./types.ts"

/** The port a host's dialogs answer through: one text per question, or undefined once dismissed. */
type InitAsk = (
  questions: readonly PlanningQuestion[],
  signal: AbortSignal,
) => Promise<readonly string[] | undefined>

/** What the wizard knows of the repository and the host before it asks. */
interface InitWizardContext {
  /** The forge the repository's remote is on, when its host names one. */
  readonly remoteForge?: ForgeKind | undefined
  /** The model names this host offers, for the role model questions; none, and they are not asked. */
  readonly roleModels?: readonly string[] | undefined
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
}

/** What a question came to: an option's value or typed text. */
interface Picked {
  readonly value: string
  readonly typed: boolean
}

/** How often a typed answer that cannot be a setting is asked again before the wizard gives up. */
const MAX_TYPED_ATTEMPTS = 3

/** The longest question a dialog shows. */
const MAX_QUESTION_CHARACTERS = 400

/** The settings' own refusals begin with this; a person in a dialog reads only the reason. */
const SETTINGS_PREFIX = "factory.toml: "

/** The option the dialog recommends is the first. */
const RECOMMENDED_INDEX = 0

/** The label of the option that ends the setup, offered beside an example of a typed answer. */
const CANCEL_LABEL = "Cancel setup"

/** A whole number of at least one. */
const POSITIVE_INTEGER = /^[1-9]\d*$/u

/**
 * Asks one question and says which option, or what text, answered it; undefined when it was
 * dismissed or the answer was blank.
 */
async function pick(session: Session, prompt: Prompt): Promise<Picked | undefined> {
  const answers = await session.ask(
    [
      {
        question: prompt.question,
        header: prompt.header,
        options: prompt.choices.map((choice) => choice.label),
        recommended: RECOMMENDED_INDEX,
      },
    ],
    session.signal,
  )
  const answer = answers?.[0]?.trim()
  if (answer === undefined || answer === "") {
    return undefined
  }
  const chosen = prompt.choices.find((choice) => choice.label === answer)
  if (chosen === undefined) {
    return { value: answer, typed: true }
  }
  return { value: chosen.value, typed: false }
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
 * the question each time it is asked again.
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
    if (answer === undefined) {
      return
    }
    const problem = validate(answer.value)
    if (problem === undefined) {
      return answer.value
    }
    asked = `${problem}. ${prompt.question}`.slice(0, MAX_QUESTION_CHARACTERS)
    return REPEAT
  })
}

/** A question whose answer is an environment variable's name. */
function askVariable(
  session: Session,
  header: string,
  question: string,
  suggestions: readonly string[],
): Promise<string | undefined> {
  return pickValid(session, { header, question, choices: suggestions.map(plain) }, (value) =>
    refusalOfSetting(() => environmentName(value, "the variable", "token")),
  )
}

/** The question of a typed text, with an example the person replaces under Other. */
interface TextPrompt {
  readonly header: string
  readonly question: string
  readonly example: string
}

/** A question whose answer is typed text: `example` is offered, and the person types their own. */
function askText(
  session: Session,
  prompt: TextPrompt,
  validate: (value: string) => string | undefined,
): Promise<string | undefined> {
  const question = `${prompt.question} Type yours under Other.`
  const choices = [plain(prompt.example), plain(CANCEL_LABEL)]
  return pickValid(session, { header: prompt.header, question, choices }, (value) => {
    if (value === CANCEL_LABEL) {
      return "Setup was cancelled"
    }
    return validate(value)
  })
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

export type { Choice, InitAsk, InitWizardContext, Session }
export { address, askText, askVariable, notBlank, pick, pickValid, plain, wholeNumber }
