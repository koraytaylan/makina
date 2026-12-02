/**
 * The normalised text of a Bash command, read the way bash reads its words: quotes and escapes removed, ANSI-C
 * escapes decoded, a leading `~` and the variables the screen knows expanded, and operators turned into
 * separators. The static screen (roleShellAccess.ts) judges the words this text names. A value the screen cannot
 * know becomes the unknown wildcard, so the literal text before it still decides, and no value is guessed.
 */

/** The text an unknown expansion stands for: a wildcard, so the literal text before it alone decides. */
const UNKNOWN = "*"
/** The environment the screen reads: the rules file's, which holds the values bash expands in the role's shell. */
type ShellEnvironment = Readonly<Record<string, string | undefined>>

/** The values a command's expansions resolve to: its PWD, its own assignments, the home directory. */
interface WordContext {
  readonly variables: Map<string, string>
  readonly environment: ShellEnvironment
  readonly home: string | undefined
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
/** The ANSI-C escapes that stand for one fixed character, keyed by their letter. */
const ANSI_C_ESCAPES: ReadonlyMap<string, string> = new Map([
  ["a", "\x07"],
  ["b", "\b"],
  ["e", "\x1b"],
  ["E", "\x1b"],
  ["f", "\f"],
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
  ["v", "\v"],
  ["\\", "\\"],
  ["'", "'"],
  ['"', '"'],
  ["?", "?"],
])
const ANSI_C_BYTE_DIGITS = 2
const ANSI_C_SHORT_CODE_DIGITS = 4
const ANSI_C_LONG_CODE_DIGITS = 8
/** The ANSI-C escapes that take a fixed number of hexadecimal digits, keyed by their letter. */
const ANSI_C_HEX_DIGITS: ReadonlyMap<string, number> = new Map([
  ["x", ANSI_C_BYTE_DIGITS],
  ["u", ANSI_C_SHORT_CODE_DIGITS],
  ["U", ANSI_C_LONG_CODE_DIGITS],
])
/** The most octal digits an ANSI-C octal escape takes, including its first. */
const ANSI_C_OCTAL_DIGITS = 3
const HEX_RADIX = 16
const OCTAL_RADIX = 8
const HEX_DIGITS = /^[0-9a-fA-F]+/u
const OCTAL_DIGITS = /^[0-7]+/u
/** The highest Unicode code point an ANSI-C escape may decode to. */
const MAX_CODE_POINT = 0x10_ff_ff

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

/** Decodes the escape whose letter sits at `at`, returning its text and the position after it. */
function decodeAnsiEscape(
  source: string,
  at: number,
): { readonly text: string; readonly end: number } {
  const letter = source.charAt(at)
  const fixed = ANSI_C_ESCAPES.get(letter)
  if (fixed !== undefined) {
    return { text: fixed, end: at + 1 }
  }
  // An octal escape's first digit is its letter; a hexadecimal escape's digits follow its letter.
  let start = at
  let digits = OCTAL_DIGITS
  let radix = OCTAL_RADIX
  let maxDigits = ANSI_C_OCTAL_DIGITS
  const hexDigits = ANSI_C_HEX_DIGITS.get(letter)
  if (hexDigits !== undefined) {
    start = at + 1
    digits = HEX_DIGITS
    radix = HEX_RADIX
    maxDigits = hexDigits
  }
  const found = digits.exec(source.slice(start, start + maxDigits))
  if (found === null) {
    return { text: `\\${letter}`, end: at + 1 }
  }
  const code = Number.parseInt(found[0], radix)
  if (code > MAX_CODE_POINT) {
    return { text: UNKNOWN, end: start + found[0].length }
  }
  return { text: String.fromCodePoint(code), end: start + found[0].length }
}

/** The text of an ANSI-C quoted `$'...'` body starting at `start`, and the position after its closing quote. */
function ansiQuotedBody(
  source: string,
  start: number,
): { readonly text: string; readonly end: number } {
  let text = ""
  let i = start
  while (i < source.length && source.charAt(i) !== "'") {
    if (source.charAt(i) === "\\" && i + 1 < source.length) {
      const decoded = decodeAnsiEscape(source, i + 1)
      text += decoded.text
      i = decoded.end
    } else {
      text += source.charAt(i)
      i += 1
    }
  }
  return { text, end: i + 1 }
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
    const body = ansiQuotedBody(source, i + 2)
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
  if (OPERATOR_CHARACTER.test(c)) {
    return step(" ", i + 1, quote)
  }
  return step(c, i + 1, quote)
}

/**
 * The text bash would read from `source`: quotes and escapes removed, variables and `~` expanded where the
 * screen knows them, and operators turned into word separators. Every other character passes through.
 */
function normalisedText(source: string, context: WordContext): string {
  let text = ""
  let i = 0
  let quote: Quote | undefined
  while (i < source.length) {
    const { text: piece, next, quote: after } = expandStep(source, i, quote, context)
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
 * The normalised text of a Bash command run in `cwd` under `environment`, which the screen judges. `PWD` is the
 * command's directory; every other value comes from the command's own assignments or the environment.
 */
function shellNormalisedText(command: string, cwd: string, environment: ShellEnvironment): string {
  const { HOME: home } = environment
  const context: WordContext = { variables: new Map([["PWD", cwd]]), environment, home }
  recordAssignments(command, context)
  return normalisedText(command, context)
}

export type { ShellEnvironment }
export { shellNormalisedText }
