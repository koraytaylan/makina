/**
 * The engine side of host-driven planning's questions: the decisions are queued for the mod as one
 * question set, and the mod answers or dismisses them through its own `plan-answer` and
 * `plan-cancel` requests. One set waits per engine at a time. A set has no timeout, since a person
 * may take time to decide; it settles on an answer, a dismissal or its planning's abort.
 */

import { randomUUID } from "node:crypto"
import { asRefusal } from "@makina/core/errorMessage.ts"
import { excerpt } from "@makina/core/excerpt.ts"
import { reloadSafeRegistry } from "@makina/core/hostRegistry.ts"
import { parseJsonText } from "@makina/core/jsonSpans.ts"
import { MAX_PLANNING_ANSWER_CHARACTERS, type PlanningAsk } from "@makina/core/planningDirect.ts"
import {
  PLAN_ANSWER_REQUEST,
  PLAN_CANCEL_REQUEST,
  PLAN_QUESTION_ID_PATTERN,
} from "./bridgeRequests.ts"
import { CommandRefusal } from "./commandRefusal.ts"
import { publishToMod } from "./sessionApi.ts"

/** A question set waiting for the mod: its id, how many answers it takes, and how it settles. */
interface PendingQuestions {
  readonly id: string
  readonly count: number
  /** Settles the set once: undefined means dismissed or abandoned. */
  readonly settle: (answers: readonly string[] | undefined) => void
}

interface QuestionRegistry {
  pending: PendingQuestions | undefined
}

/** The registry name the waiting question set lives under. */
const PLAN_QUESTIONS_REGISTRY_NAME = "claude-plan-questions"

/** A mod request about a question set: its request word, the set id, and the answer text after them. */
const QUESTION_REQUEST_PATTERN = /^(?<request>\S+) (?<id>\S+)(?: (?<rest>.+))?$/su

function questionRegistry(): QuestionRegistry {
  return reloadSafeRegistry<QuestionRegistry>(PLAN_QUESTIONS_REGISTRY_NAME, () => ({
    pending: undefined,
  }))
}

/**
 * Asks the person through the mod: the questions are queued as one question set, and the promise
 * settles with the mod's answers, or undefined once the mod dismissed them or `signal` aborted.
 * @throws {Error} A refusal while another set is waiting, or when the set could not be queued.
 */
const askThroughMod: PlanningAsk = (questions, signal) => {
  const registry = questionRegistry()
  if (registry.pending !== undefined) {
    return Promise.reject(
      new Error(asRefusal("another planning question set is already waiting for an answer")),
    )
  }
  if (signal.aborted) {
    return Promise.resolve(undefined)
  }
  return new Promise((resolve, reject) => {
    const id = randomUUID()
    const release = (): void => {
      signal.removeEventListener("abort", abandon)
      if (registry.pending === pending) {
        registry.pending = undefined
      }
    }
    const pending: PendingQuestions = {
      id,
      count: questions.length,
      settle: (answers) => {
        release()
        resolve(answers)
      },
    }
    const abandon = (): void => pending.settle(undefined)
    registry.pending = pending
    signal.addEventListener("abort", abandon, { once: true })
    try {
      publishToMod({ kind: "question", id, questions }, "the planning questions")
    } catch (error) {
      release()
      reject(error)
    }
  })
}

/**
 * The waiting set the mod names. An unknown id (an answer after the set settled or the engine
 * reloaded) is refused quietly by reason, never echoed.
 */
function pendingQuestions(id: string): PendingQuestions {
  const { pending } = questionRegistry()
  if (!(PLAN_QUESTION_ID_PATTERN.test(id) && pending?.id === id)) {
    throw new CommandRefusal("unknown-id", "no planning question set is waiting under that id")
  }
  return pending
}

/** The mod's answers: a JSON array of one nonblank string per question, each excerpted to its bound. */
function parsedAnswers(text: string, count: number): readonly string[] | undefined {
  const answers = parseJsonText(text)
  if (
    !Array.isArray(answers) ||
    answers.length !== count ||
    !answers.every((answer: unknown) => typeof answer === "string" && answer.trim() !== "")
  ) {
    return undefined
  }
  return answers.map((answer: string) => excerpt(answer, MAX_PLANNING_ANSWER_CHARACTERS))
}

/**
 * Serves the mod's `plan-answer <id> <JSON answers>` or `plan-cancel <id>` request, or returns
 * undefined for any other request text. Malformed answers to the waiting set dismiss it, so its
 * planning reports the decisions as unanswered rather than waiting forever or guessing.
 * @throws {CommandRefusal} For an unknown id, or for answers that are not one per question.
 */
function planQuestionReply(args: string): string | undefined {
  const match = QUESTION_REQUEST_PATTERN.exec(args)
  if (match === null) {
    return undefined
  }
  const [, request, id, rest] = match
  if (request === PLAN_CANCEL_REQUEST && rest === undefined) {
    pendingQuestions(id).settle(undefined)
    return "The planning questions were dismissed; no planning branch is created."
  }
  if (request !== PLAN_ANSWER_REQUEST || rest === undefined) {
    return undefined
  }
  const pending = pendingQuestions(id)
  const answers = parsedAnswers(rest, pending.count)
  pending.settle(answers)
  if (answers === undefined) {
    throw new CommandRefusal(
      "invalid-arguments",
      `the planning answers must be a JSON array of ${pending.count} nonblank strings; the questions were dismissed`,
    )
  }
  return "The planning answers were received."
}

export { askThroughMod, PLAN_QUESTIONS_REGISTRY_NAME, planQuestionReply }
