/**
 * The mod side of host-driven planning's questions: each decision of a question set is asked in its
 * own dialog, in order, and the answers go back to the engine through the `plan-answer` mod request.
 * A dismissed dialog, a session with no one to ask, a blank typed answer or an option list the dialog
 * cannot tell apart dismisses the whole set through `plan-cancel`, so planning reports its decisions
 * as unanswered; an answer is never picked on the person's behalf.
 */

import { plainCauseText } from "../../core/src/errorMessage.ts"
import { excerpt, printableText } from "../../core/src/excerpt.ts"
import type { PlanningQuestion } from "../../core/src/planningQuestion.ts"
import { foldSequentially } from "../../core/src/sequential.ts"
import {
  PLAN_ANSWER_REQUEST,
  PLAN_CANCEL_REQUEST,
  type QuestionRequestPayload,
} from "./bridgeRequests.ts"
import { MOD_REQUEST_COMMAND_NAME } from "./commandCatalog.ts"
import { type CommandOutcome, logDebug, logTranscript, runCommandInEngine } from "./modSupport.ts"
import type { ModHookContext } from "./modTypes.js"

/** The mark of the option currently active in settings; already implies recommended order. */
const CURRENT_OPTION_SUFFIX = " (current)"
/** The mark of the recommended option, which the dialog lists first. */
const RECOMMENDED_SUFFIX = " (Recommended)"

/**
 * Most UTF-16 code units of an answer typed under the dialog's Other. Even when JSON doubles every
 * one of them, the most answers of a set still fit one mod request of MAX_COMMAND_TEXT_CHARS, and it
 * stays within the engine's own answer bound.
 */
const MAX_TYPED_ANSWER_CHARACTERS = 400

/** The transcript line for decisions that could reach the engine neither as answers nor as a dismissal. */
const UNDELIVERED_DECISIONS_TEXT =
  "the planning decisions could not be sent to the Makina engine; the planning keeps waiting for them, so reload the plugin to end it"

/** One decision as the dialog offers it: the labels shown, and the option each label answers. */
interface OfferedQuestion {
  readonly labels: readonly string[]
  readonly answers: readonly string[]
}

/** The labels of one decision, recommended option first and marked, each made printable. */
function offered(question: PlanningQuestion): OfferedQuestion {
  const recommended = question.options[question.recommended] ?? ""
  const others = question.options.filter((_, index) => index !== question.recommended)
  let firstLabel = recommended
  if (!recommended.endsWith(CURRENT_OPTION_SUFFIX)) {
    firstLabel = `${recommended}${RECOMMENDED_SUFFIX}`
  }
  return {
    labels: [printableText(firstLabel), ...others.map((option) => printableText(option))],
    answers: [recommended, ...others],
  }
}

/**
 * The answer one dialog pick stands for: the option of a label, or the text typed under Other,
 * printable and bounded. Undefined for a blank typed answer, which answers nothing.
 */
function pickedAnswer(choice: OfferedQuestion, picked: string): string | undefined {
  const index = choice.labels.indexOf(picked)
  if (index !== -1) {
    return choice.answers[index]
  }
  const typed = excerpt(printableText(picked).trim(), MAX_TYPED_ANSWER_CHARACTERS)
  if (typed === "") {
    return undefined
  }
  return typed
}

/**
 * Asks one decision and resolves its answer, or undefined when it has none: a dismissal or a `-p`
 * session rejects the dialog, and labels that repeat would leave the pick ambiguous, so they are
 * never asked.
 */
async function askedAnswer(
  $: ModHookContext,
  question: PlanningQuestion,
): Promise<string | undefined> {
  const choice = offered(question)
  if (new Set(choice.labels).size !== choice.labels.length) {
    logDebug($, "a planning decision repeats an option label, so it was not asked")
    return undefined
  }
  let picked: string
  try {
    picked = await $.ui.ask(printableText(question.question), {
      header: printableText(question.header),
      options: choice.labels,
    })
  } catch (error) {
    logDebug($, `a planning decision was not answered: ${plainCauseText(error)}`)
    return undefined
  }
  return pickedAnswer(choice, picked)
}

/** Asks every decision in order; the first one left unanswered leaves the whole set unanswered, and nothing after it is asked. */
function askedAnswers(
  $: ModHookContext,
  questions: readonly PlanningQuestion[],
): Promise<readonly string[] | undefined> {
  return foldSequentially<PlanningQuestion, readonly string[] | undefined>(
    questions,
    [],
    async (answers, question) => {
      if (answers === undefined) {
        return
      }
      const answer = await askedAnswer($, question)
      if (answer === undefined) {
        return
      }
      return [...answers, answer]
    },
  )
}

/** Sends one question-set request to the engine and says whether the set is settled there. */
async function settledInEngine($: ModHookContext, request: string): Promise<boolean> {
  const outcome: CommandOutcome = await runCommandInEngine($, MOD_REQUEST_COMMAND_NAME, request)
  if (outcome.ok) {
    return true
  }
  logDebug($, `a planning question request was not served: ${outcome.text}`)
  // An unknown id is a set the engine already settled (an abort, an unload or a refused answer).
  return outcome.reason === "unknown-id"
}

/**
 * Asks a planning question set and settles it in the engine: the answers, or the dismissal when any
 * decision is left unanswered. Answers the engine could not take are dismissed instead, and decisions
 * that reach the engine neither way are a transcript line, since that planning waits for them.
 */
async function askPlanningQuestions(
  $: ModHookContext,
  payload: QuestionRequestPayload,
): Promise<void> {
  const answers = await askedAnswers($, payload.questions)
  if (
    answers !== undefined &&
    (await settledInEngine($, `${PLAN_ANSWER_REQUEST} ${payload.id} ${JSON.stringify(answers)}`))
  ) {
    return
  }
  if (!(await settledInEngine($, `${PLAN_CANCEL_REQUEST} ${payload.id}`))) {
    logTranscript($, UNDELIVERED_DECISIONS_TEXT)
  }
}

export { askPlanningQuestions, offered }
