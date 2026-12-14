/**
 * The normalised text of a Bash command, read the way bash reads its words: quotes and escapes removed, ANSI-C
 * escapes decoded, a leading `~` and the variables the screen knows expanded, and operators turned into
 * separators. Two kinds of separator keep what they were (roleShellBounds.ts): an unquoted `>` still marks its
 * redirection, and an unquoted operator that ends one command and begins the next still marks that bound. The
 * static screen (roleShellAccess.ts) judges the words this text names.
 * A value the screen cannot know becomes the unknown wildcard, so the literal text before it still decides, and
 * no value is guessed.
 *
 * An ANSI-C quote has two readings (roleShellAnsi.ts), and the screen judges the text of each.
 */

import { ansiQuotedBody, UNKNOWN } from "./roleShellAnsi.ts"
import { boundStep, type Nesting, OUTPUT_REDIRECTION, REDIRECTION_MARK } from "./roleShellBounds.ts"

/** The environment the screen reads: the rules file's, which holds the values bash expands in the role's shell. */
type ShellEnvironment = Readonly<Record<string, string | undefined>>

/**
 * The values a command's expansions resolve to: its PWD, its own assignments, the home directory. `legacyQuotes`
 * says an ANSI-C quote is read as bash 3.2 reads it, and not as a bash from 4.2 on.
 */
interface WordContext {
  readonly variables: Map<string, string>
  readonly environment: ShellEnvironment
  readonly home: string | undefined
  readonly legacyQuotes: boolean
}

/** The shell quote a position is inside, if any. */
type Quote = "'" | '"'

/** One lexical unit of the command: its normalised text, the position after it and the quote state after it. */
interface Step {
  readonly text: string
  readonly next: number
  readonly quote: Quote | undefined
}

const PLAIN_NAME = /^[A-Za-z_]\w*$/u
const NAME_START = /^[A-Za-z_]\w*/u
const SPECIAL_PARAMETER = /[@*#?$!\-0-9]/u
/** The special parameters that hold a count, a status or shell flags, which never spell a path; `$$` and `$!` are process ids. */
const PATHLESS_PARAMETER = /[#?-]/u
const OPERATOR_CHARACTER = /[;&|<>(){},`]/u
const OPENS_WORD = /[\s;&|(=:]/u
const TILDE_ALONE_END = /[\s/;&|()]/u
const TILDE_USER_NAME = /^[^\s/;&|()]*/u
const ASSIGNMENT_WORD =
  /(?:^|[\s;&|()])(?<name>[A-Za-z_]\w*)=(?<value>(?:"[^"]*"|'[^']*'|\\.|[^\s;&|()"'])*)/gu
/** The characters a backslash escapes inside double quotes; any other backslash stays literal there. */
const DOUBLE_QUOTE_ESCAPABLE = new Set(["$", "`", '"', "\\", "\n"])
function step(text: string, next: number, quote: Quote | undefined): Step {
  return { text, next, quote }
}

/** The text a `$name` or `${name}` stands for when the screen knows it, or the unknown wildcard. */
function variableText(name: string, context: WordContext): string {
  if (!PLAIN_NAME.test(name)) {
    return UNKNOWN
  }
  return context.variables.get(name) ?? context.environment[name] ?? UNKNOWN
}

/**
 * The text a `${...}` stands for. A plain name is its value when the screen knows it. Any other form (a
 * default, an assignment, a pattern, a length) yields the name's value or the unknown wildcard, plus the
 * words after the name, which bash may read whatever the name holds, so a protected path written as a default
 * is still judged.
 */
function braceText(inner: string, context: WordContext): string {
  const name = NAME_START.exec(inner)?.[0] ?? ""
  if (name === inner) {
    return variableText(name, context)
  }
  let head = UNKNOWN
  if (name !== "") {
    head = variableText(name, context)
  }
  return `${head} ${normalisedText(inner.slice(name.length), context)}`
}

/** Whether the character before `i` lets a `~` or an assignment open a word. */
function opensWord(source: string, i: number): boolean {
  return i === 0 || OPENS_WORD.test(source.charAt(i - 1))
}

/** The step for a `${` at `i`, which ends at the first closing brace. */
function bracedStep(
  source: string,
  i: number,
  quote: Quote | undefined,
  context: WordContext,
): Step {
  const close = source.indexOf("}", i + 2)
  if (close < 0) {
    return step(UNKNOWN, source.length, quote)
  }
  return step(braceText(source.slice(i + 2, close), context), close + 1, quote)
}

/** The step for a `$` at `i`: an ANSI-C body, a substitution's opener, a braced or bare name, or a special parameter. */
function dollarStep(
  source: string,
  i: number,
  quote: Quote | undefined,
  context: WordContext,
): Step {
  const next = source.charAt(i + 1)
  if (next === "") {
    return step("$", i + 1, quote)
  }
  if (next === "'" && quote === undefined) {
    const body = ansiQuotedBody(source, i + 2, context.legacyQuotes)
    return step(body.text, body.end, undefined)
  }
  if (next === '"' && quote === undefined) {
    return step("", i + 2, '"')
  }
  if (next === "(") {
    return step(" ", i + 2, quote)
  }
  if (next === "{") {
    return bracedStep(source, i, quote, context)
  }
  const name = NAME_START.exec(source.slice(i + 1))?.[0]
  if (name !== undefined) {
    return step(variableText(name, context), i + 1 + name.length, quote)
  }
  if (PATHLESS_PARAMETER.test(next)) {
    return step("", i + 2, quote)
  }
  if (SPECIAL_PARAMETER.test(next)) {
    return step(UNKNOWN, i + 2, quote)
  }
  return step("$", i + 1, quote)
}

/** The step for a `~` at `i` that opens a word: the home directory, or an unresolvable other user's. */
function tildeStep(source: string, i: number, context: WordContext): Step {
  const after = source.charAt(i + 1)
  if (after === "" || TILDE_ALONE_END.test(after)) {
    return step(context.home ?? UNKNOWN, i + 1, undefined)
  }
  const name = TILDE_USER_NAME.exec(source.slice(i + 1))?.[0] ?? ""
  return step(`/${UNKNOWN}`, i + 1 + name.length, undefined)
}

/** The step for a backslash at `i`: it escapes the character after it, and a newline after it continues the word. */
function escapeStep(source: string, i: number, quote: Quote | undefined): Step {
  const escaped = source.charAt(i + 1)
  if (escaped === "") {
    return step("", i + 1, quote)
  }
  // A backslash before a newline continues the word, so both characters vanish.
  if (escaped === "\n") {
    return step("", i + 2, quote)
  }
  if (quote === '"' && !DOUBLE_QUOTE_ESCAPABLE.has(escaped)) {
    return step("\\", i + 1, quote)
  }
  return step(escaped, i + 2, quote)
}

/** The step for one character or escape at `i`, given the quote state before it. */
function expandStep(
  source: string,
  i: number,
  quote: Quote | undefined,
  context: WordContext,
): Step {
  const c = source.charAt(i)
  if (quote === "'") {
    if (c === "'") {
      return step("", i + 1, undefined)
    }
    return step(c, i + 1, quote)
  }
  if (c === '"') {
    if (quote === '"') {
      return step("", i + 1, undefined)
    }
    return step("", i + 1, '"')
  }
  if (quote === undefined && c === "'") {
    return step("", i + 1, "'")
  }
  if (c === "\\") {
    return escapeStep(source, i, quote)
  }
  if (c === "$") {
    return dollarStep(source, i, quote, context)
  }
  if (c === "~" && quote === undefined && opensWord(source, i)) {
    return tildeStep(source, i, context)
  }
  if (c === OUTPUT_REDIRECTION && quote === undefined) {
    return step(` ${REDIRECTION_MARK} `, i + 1, quote)
  }
  if (OPERATOR_CHARACTER.test(c)) {
    return step(" ", i + 1, quote)
  }
  return step(c, i + 1, quote)
}

/**
 * The text bash would read from `source`: quotes and escapes removed, variables and `~` expanded where the
 * screen knows them, and operators turned into word separators. Every other character passes through. Given a
 * `nesting`, the text is a whole command's and its bounds are marked; without one it is a value's or an
 * expansion's, which bounds no command.
 */
function normalisedText(source: string, context: WordContext, nesting?: Nesting): string {
  let text = ""
  let i = 0
  let quote: Quote | undefined
  while (i < source.length) {
    let bound: Step | undefined
    if (nesting !== undefined && quote === undefined) {
      bound = boundStep(source, i, nesting)
    }
    const { text: piece, next, quote: after } = bound ?? expandStep(source, i, quote, context)
    text += piece
    i = next
    quote = after
  }
  return text
}

/**
 * Records each `NAME=value` assignment the command makes, so later `$NAME` expansions resolve. An
 * over-approximation: an assignment word is taken wherever it stands, which can only add a known value.
 */
function recordAssignments(command: string, context: WordContext): void {
  for (const match of command.matchAll(ASSIGNMENT_WORD)) {
    context.variables.set(
      match.groups?.name ?? "",
      normalisedText(match.groups?.value ?? "", context),
    )
  }
}

/**
 * The normalised texts of a Bash command run in `cwd` under `environment`, which the screen judges: one for each
 * reading of its ANSI-C quotes, and one alone where the readings agree. `PWD` is the command's directory; every
 * other value comes from the command's own assignments or the environment.
 */
function shellNormalisedTexts(
  command: string,
  cwd: string,
  environment: ShellEnvironment,
): readonly string[] {
  const { HOME: home } = environment
  const modes = [false]
  if (command.includes("$'")) {
    modes.push(true)
  }
  const texts = modes.map((legacyQuotes) => {
    const context: WordContext = {
      variables: new Map([["PWD", cwd]]),
      environment,
      home,
      legacyQuotes,
    }
    recordAssignments(command, context)
    return normalisedText(command, context, [])
  })
  return [...new Set(texts)]
}

export type { ShellEnvironment }
export { shellNormalisedTexts }
