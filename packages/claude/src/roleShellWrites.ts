/**
 * The words of a Bash command's normalised text (roleShellWords.ts) that the command writes, as far as the static
 * screen (roleShellAccess.ts) can tell. The screen refuses a command that would write host configuration in the
 * role's checkout (hostConfigurationPaths.ts) early and in plain words; it is one line of defence and no rule
 * rests on it.
 *
 * A write is told in two ways. The word after an output redirection is written, wherever it stands: `>`, `>>`,
 * `>|`, `&>` and `<>`, with or without a descriptor. And when a word of one command is the name of one of
 * {@link WRITING_PROGRAMS}, every word of that command counts as written, since the text keeps no order of a
 * program's operands. A command is the text between two bounds the normalised text marks (roleShellBounds.ts).
 *
 * So it still refuses more than a write. Where the text marks no bound, the words are one command's: a quoted
 * script (`sh -c 'rm -f out; cat opencode.json'`), a here-document's line, a comment after a command, and a
 * command substitution together with the command it stands in. And a command that only reads host
 * configuration while it runs a writing program is refused (`cp opencode.json notes/copy.json`), as is one
 * that runs a subcommand named like one (`git mv`, `git rm`) or only names one as an operand.
 *
 * It does not see a write by any other program: an interpreter, an editor that writes in place (`sed -i`), Git
 * (`git checkout <commit> -- <path>`, `git apply`, `git stash pop`), a build tool or a package manager. Nor does
 * it see a name that reaches a writing program from another command (a pipe into `xargs`, a loop's variable),
 * a brace expansion that spells one (`opencode.{json,jsonc}`), a path computed at run time, a file the command
 * runs, or a write to a plain name that a later command renames or links into place by a program it does not
 * know.
 */

import { basename } from "node:path"
import { COMMAND_BOUND, REDIRECTION_MARK, SUBSTITUTION_BOUND } from "./roleShellBounds.ts"

/** Characters that separate two words in the normalised text; the marks of a redirection and of a bound are no words. */
const WORD_SEPARATOR = new RegExp(
  `[\\s;&|<>=,:${REDIRECTION_MARK}${COMMAND_BOUND}${SUBSTITUTION_BOUND}]+`,
  "u",
)

/** White space, which alone separates the tokens a redirection mark is looked for between. */
const WHITE_SPACE = /\s+/u
const LEADING_ASSIGNMENT = /^[A-Za-z_]\w*=/u
const DURATION_TOKEN = /^\d+(?:\.\d+)?[smhd]?$/u
const COMMAND_PREFIXES = new Set([
  "!",
  "time",
  "then",
  "do",
  "else",
  "elif",
  "if",
  "while",
  "until",
  "{",
  "coproc",
  "nohup",
  "exec",
])
const OPTION_WRAPPERS = new Set(["command", "builtin"])
const SUDO_VALUE_FLAGS = new Set([
  "-u",
  "--user",
  "-g",
  "--group",
  "-h",
  "--host",
  "-C",
  "--close-from",
  "-D",
  "--chdir",
  "-p",
  "--prompt",
  "-r",
  "--role",
  "-t",
  "--type",
])
const ENV_VALUE_FLAGS = new Set([
  "-u",
  "--unset",
  "-C",
  "--chdir",
  "-S",
  "--split-string",
  "--block-signal",
  "--default-signal",
  "--ignore-signal",
])
const DURATION_WRAPPERS = new Map<string, ReadonlySet<string>>([
  ["nice", new Set(["-n", "--adjustment"])],
  ["timeout", new Set(["-k", "--kill-after", "-s", "--signal"])],
])
const SHELL_INTERPRETERS = new Set(["sh", "bash", "dash", "zsh", "ash", "ksh", "fish", "eval"])
const GIT_VALUE_FLAGS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace"])
const GIT_WRITING_SUBCOMMANDS = new Set(["rm", "mv"])

/** The programs that create, replace or remove what they are given, by the name a command runs them under. */
const WRITING_PROGRAMS: ReadonlySet<string> = new Set([
  "cp",
  "dd",
  "install",
  "ln",
  "mkdir",
  "mv",
  "patch",
  "rm",
  "rmdir",
  "rsync",
  "tee",
  "touch",
  "truncate",
])

/** The words of one white-space token, as the screen splits them. */
function wordsOf(token: string): string[] {
  return token.split(WORD_SEPARATOR).filter((word) => word.length > 0)
}

function skipFlagTokens(
  tokens: readonly string[],
  start: number,
  valueFlags?: ReadonlySet<string>,
): number {
  let index = start
  while (index < tokens.length && (tokens[index] ?? "").startsWith("-")) {
    const flag = tokens[index] ?? ""
    index += 1
    if (flag === "--") {
      break
    }
    if (valueFlags?.has(flag) && index < tokens.length) {
      index += 1
    }
  }
  return index
}

function advanceWrapper(
  tokens: readonly string[],
  index: number,
  head: string,
): number | undefined {
  if (COMMAND_PREFIXES.has(head)) {
    return index + 1
  }
  if (OPTION_WRAPPERS.has(head)) {
    return skipFlagTokens(tokens, index + 1)
  }
  if (head === "sudo" || head === "doas") {
    return skipFlagTokens(tokens, index + 1, SUDO_VALUE_FLAGS)
  }
  if (head === "env") {
    let next = skipFlagTokens(tokens, index + 1, ENV_VALUE_FLAGS)
    while (next < tokens.length && LEADING_ASSIGNMENT.test(tokens[next] ?? "")) {
      next += 1
    }
    return next
  }
  const durationFlags = DURATION_WRAPPERS.get(head)
  if (durationFlags !== undefined) {
    const afterFlags = skipFlagTokens(tokens, index + 1, durationFlags)
    if (DURATION_TOKEN.test(tokens[afterFlags] ?? "")) {
      return afterFlags + 1
    }
    return afterFlags
  }
  return undefined
}

function commandHeadStart(tokens: readonly string[]): number {
  let index = 0
  while (index < tokens.length) {
    const token = tokens[index] ?? ""
    if (token === REDIRECTION_MARK) {
      index += 2
    } else if (LEADING_ASSIGNMENT.test(token)) {
      index += 1
    } else {
      const next = advanceWrapper(tokens, index, basename(token))
      if (next === undefined) {
        return index
      }
      index = next
    }
  }
  return -1
}

function gitSubcommandWrites(tokens: readonly string[], start: number): boolean {
  let index = start
  while (index < tokens.length) {
    const token = tokens[index] ?? ""
    if (GIT_VALUE_FLAGS.has(token)) {
      index += 2
    } else if (token.startsWith("-")) {
      index += 1
    } else {
      return GIT_WRITING_SUBCOMMANDS.has(token)
    }
  }
  return false
}

function subcommandWrites(subcommand: string): boolean {
  const tokens = subcommand.split(WHITE_SPACE).filter((token) => token.length > 0)
  const headIndex = commandHeadStart(tokens)
  if (headIndex < 0) {
    return false
  }
  const head = basename(tokens[headIndex] ?? "")
  if (WRITING_PROGRAMS.has(head)) {
    return true
  }
  if (head === "git") {
    return gitSubcommandWrites(tokens, headIndex + 1)
  }
  if (SHELL_INTERPRETERS.has(head) || head === "xargs") {
    return tokens
      .slice(headIndex + 1)
      .flatMap(wordsOf)
      .some((word) => WRITING_PROGRAMS.has(basename(word)))
  }
  return false
}

/**
 * The words one `command` of the normalised text writes: every word when a command-position program
 * writes (including inside `$(...)` / `` `...` ``), and otherwise the words after a redirection mark.
 */
function writtenBy(command: string): string[] {
  const tokens = command.split(WHITE_SPACE).filter((token) => token.length > 0)
  const words = tokens.flatMap(wordsOf)
  const subcommands = command.split(SUBSTITUTION_BOUND)
  if (subcommands.some(subcommandWrites)) {
    return words
  }
  return tokens.flatMap((token, index) => {
    if (tokens[index - 1] === REDIRECTION_MARK) {
      return wordsOf(token)
    }
    return []
  })
}

/** The words of the normalised `text` that it writes: those each of its commands writes. */
function writtenWords(text: string): ReadonlySet<string> {
  return new Set(text.split(COMMAND_BOUND).flatMap(writtenBy))
}

export { WORD_SEPARATOR, writtenWords }
