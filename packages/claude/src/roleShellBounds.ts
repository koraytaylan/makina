/**
 * The two separators the normalised text of a Bash command (roleShellWords.ts) keeps the meaning of, and the
 * reading of the second: the mark of an output redirection, whose next word the command writes, and the mark of
 * a bound between two commands. The static screen reads both to tell which words a command writes
 * (roleShellWrites.ts).
 */

/** The operator character every output redirection holds: `>`, `>>`, `>|`, `&>` and `<>`. */
const OUTPUT_REDIRECTION = ">"
/**
 * What an unquoted output redirection becomes in the normalised text, between two spaces: a private-use
 * character, which no command is written with, so the word that follows it is the one the command writes
 * (roleShellWrites.ts).
 */
const REDIRECTION_MARK = "\ue000"
/**
 * What an unquoted bound between two commands becomes in the normalised text, between two spaces, a private-use
 * character as well: `;`, `&`, `|` (so `&&`, `||` and `|&` too), a newline, and the parentheses of a subshell
 * or of a process substitution. No bound is marked where bash reads none or the text cannot tell: inside quotes,
 * in the `&` and `|` that belong to a redirection (`2>&1`, `&>`, `>|`), in a parameter expansion, and inside a
 * command substitution, whose words are words of the command it stands in.
 */
const COMMAND_BOUND = "\ue001"
/**
 * Command boundary inside a command substitution (`$(...)` or `` `...` ``): separates commands
 * within the substitution for command-position inspection without splitting them out of the
 * surrounding command.
 */
const SUBSTITUTION_BOUND = "\ue003"
/** The operators that end a command wherever they stand unquoted, but for those of a redirection. */
const LIST_OPERATOR = /[;&|\n]/u
/** The operator a redirection begins with; an `&` or `|` right after one, and an `&` right before `>`, belong to it. */
const REDIRECTION_OPERATOR = /[<>]/u
/** What the text is inside of, innermost last: a subshell's parentheses, or a command substitution of either spelling. */
const SUBSHELL = "subshell"
const SUBSTITUTION = "substitution"
const BACKQUOTES = "backquotes"
type Nesting = (typeof SUBSHELL | typeof SUBSTITUTION | typeof BACKQUOTES)[]

/** What one bound becomes: its text, the position after it, and no quote, since a bound is read outside quotes. */
interface BoundStep {
  readonly text: string
  readonly next: number
  readonly quote: undefined
}

function boundAt(text: string, next: number): BoundStep {
  return { text, next, quote: undefined }
}

/** The bound's mark, or a substitution bound inside a command substitution. */
function boundText(nesting: Nesting): string {
  if (nesting.some((opening) => opening !== SUBSHELL)) {
    return ` ${SUBSTITUTION_BOUND} `
  }
  return ` ${COMMAND_BOUND} `
}

/** Whether the `&` or `|` at `i` belongs to a redirection (`>&`, `<&`, `>|`, `&>`) and so ends no command. */
function inRedirection(source: string, i: number): boolean {
  return (
    REDIRECTION_OPERATOR.test(source.charAt(i - 1)) ||
    (source.charAt(i) === "&" && source.charAt(i + 1) === OUTPUT_REDIRECTION)
  )
}

/**
 * The step for an unquoted character at `i` that ends a command, or opens or closes a subshell or a command
 * substitution, recorded in `nesting`; undefined for any other character.
 */
function boundStep(source: string, i: number, nesting: Nesting): BoundStep | undefined {
  const c = source.charAt(i)
  if (c === "$" && source.charAt(i + 1) === "(") {
    nesting.push(SUBSTITUTION)
    return boundAt(` ${SUBSTITUTION_BOUND} `, i + 2)
  }
  if (c === "`") {
    const open = nesting.lastIndexOf(BACKQUOTES)
    if (open < 0) {
      nesting.push(BACKQUOTES)
    } else {
      nesting.splice(open)
    }
    return boundAt(` ${SUBSTITUTION_BOUND} `, i + 1)
  }
  if (c === "(") {
    const text = boundText(nesting)
    nesting.push(SUBSHELL)
    return boundAt(text, i + 1)
  }
  if (c === ")") {
    const closed = nesting.at(-1)
    if (closed === BACKQUOTES) {
      return boundAt(` ${SUBSTITUTION_BOUND} `, i + 1)
    }
    nesting.pop()
    if (closed === SUBSTITUTION) {
      return boundAt(` ${SUBSTITUTION_BOUND} `, i + 1)
    }
    return boundAt(boundText(nesting), i + 1)
  }
  if (LIST_OPERATOR.test(c) && !inRedirection(source, i)) {
    return boundAt(boundText(nesting), i + 1)
  }
  return undefined
}

export type { Nesting }
export { boundStep, COMMAND_BOUND, OUTPUT_REDIRECTION, REDIRECTION_MARK, SUBSTITUTION_BOUND }
