/**
 * Which host an install or uninstall serves: the one the command names, or, with none named, the person's answer to
 * one question that shows which host programs are on `PATH` (an install asks it only where makina is not yet installed). Without a terminal there is no one to ask, so the
 * command is refused with its three forms.
 */
import { refusalOf } from "@makina/core/errorMessage.ts"
import { forEachSequentially } from "@makina/core/sequential.ts"
import {
  HOST_CHOICES,
  HOST_NAMES,
  HOST_PROGRAMS,
  type HostChoice,
  type ProgramFinder,
  parseHostChoice,
} from "./hosts.ts"

/** What choosing a host needs: whether a person is at a terminal, how to ask them, and how programs are found. */
interface HostQuestionContext {
  readonly terminal: boolean
  readonly ask: (question: string) => Promise<string>
  readonly find: ProgramFinder
}

/** The word a person may answer with for both hosts, beside `all`. */
const BOTH_ANSWER = "both"

/** The width of the column that names each choice in the question. */
const CHOICE_COLUMN = 10

/** The three forms of `verb`, as a sentence names them. */
function commandForms(verb: string): string {
  return HOST_CHOICES.map((choice) => `makina ${verb} ${choice}`).join(", ")
}

/** The question asked for `verb`: each choice with whether its host program is on `PATH`. */
async function hostQuestion(verb: string, find: ProgramFinder): Promise<string> {
  const lines = [`Which host is this ${verb} for?`]
  await forEachSequentially(HOST_PROGRAMS, async (program) => {
    const found = await find(program)
    let where = `${program} is not on PATH`
    if (found !== undefined) {
      where = `found at ${found}`
    }
    lines.push(`  ${program.padEnd(CHOICE_COLUMN)}${HOST_NAMES[program]} (${where})`)
  })
  lines.push(`  ${"all".padEnd(CHOICE_COLUMN)}both`)
  lines.push(`Answer ${HOST_CHOICES.join(", ")}: `)
  return lines.join("\n")
}

/** The choice an answer names: a host choice, or `both` for all; undefined for anything else. */
function answeredChoice(answer: string): HostChoice | undefined {
  const word = answer.trim().toLowerCase()
  if (word === BOTH_ANSWER) {
    return "all"
  }
  return parseHostChoice(word)
}

/**
 * The host `verb` serves: the one `words` names, else the person's answer.
 * @throws {Error} A refusal naming the command's forms for more than one word, a word or an answer that names no
 *   host, and no host named without a terminal.
 */
async function chooseHost(
  verb: string,
  words: readonly string[],
  context: HostQuestionContext,
): Promise<HostChoice> {
  const forms = commandForms(verb)
  const [word, ...extra] = words
  if (extra.length > 0) {
    throw new Error(refusalOf(`makina ${verb} takes at most one host; run ${forms}`))
  }
  if (word !== undefined) {
    const named = parseHostChoice(word)
    if (named === undefined) {
      throw new Error(refusalOf(`${word} is not a host makina knows; run ${forms}`))
    }
    return named
  }
  if (!context.terminal) {
    throw new Error(
      refusalOf(`makina ${verb} needs a host when no terminal can answer for it; run ${forms}`),
    )
  }
  const answer = await context.ask(await hostQuestion(verb, context.find))
  const chosen = answeredChoice(answer)
  if (chosen === undefined) {
    throw new Error(refusalOf(`"${answer.trim()}" names no host, so nothing changed; run ${forms}`))
  }
  return chosen
}

export type { HostQuestionContext }
export { chooseHost }
