/** The scripted dialog the wizard tests answer through: a port that answers from a script and records every question. */
import type { InitAsk } from "../src/initWizardAsk.ts"
import {
  characterCount,
  MAX_DECISION_OPTION_CHARACTERS,
  type PlanningQuestion,
} from "../src/planningQuestion.ts"

/** What a person answers: each question's chip with the option or text that answers it, in the order asked. */
type Script = readonly (readonly [header: string, answer: string])[]

/** Most options a dialog question holds, and the fewest. */
const MOST_OPTIONS = 4
const FEWEST_OPTIONS = 2
/** The longest chip and question a dialog shows. */
const LONGEST_CHIP = 12
const LONGEST_QUESTION = 400

const SIGNAL = new AbortController().signal

/** A port that answers from a script, in order per chip, and records every question put to it. */
function scripted(script: Script): { ask: InitAsk; asked: PlanningQuestion[] } {
  const asked: PlanningQuestion[] = []
  const queues = new Map<string, string[]>()
  for (const [header, answer] of script) {
    queues.set(header, [...(queues.get(header) ?? []), answer])
  }
  const ask: InitAsk = (questions) => {
    const answers = questions.map((question) => {
      asked.push(question)
      const answer = queues.get(question.header)?.shift()
      if (answer === undefined) {
        throw new Error(`no answer scripted for ${question.header}`)
      }
      return answer
    })
    return Promise.resolve(answers)
  }
  return { ask, asked }
}

/** What in the questions a dialog could not show: an option count, a chip, a question or an option out of bounds; none when all fit. */
function dialogViolations(asked: readonly PlanningQuestion[]): string[] {
  return asked.flatMap((question) => {
    const problems: string[] = []
    if (question.options.length < FEWEST_OPTIONS || question.options.length > MOST_OPTIONS) {
      problems.push(`${question.header}: ${question.options.length} options`)
    }
    if ([...question.header].length > LONGEST_CHIP) {
      problems.push(`${question.header}: chip too long`)
    }
    if ([...question.question].length > LONGEST_QUESTION) {
      problems.push(`${question.header}: question too long`)
    }
    if (
      question.options.some((option) => characterCount(option) > MAX_DECISION_OPTION_CHARACTERS)
    ) {
      problems.push(`${question.header}: option too long`)
    }
    return problems
  })
}

export type { Script }
export { dialogViolations, SIGNAL, scripted }
