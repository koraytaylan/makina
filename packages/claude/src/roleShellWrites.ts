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
import { COMMAND_BOUND, REDIRECTION_MARK } from "./roleShellBounds.ts"

/** Characters that separate two words in the normalised text; the marks of a redirection and of a bound are no words. */
const WORD_SEPARATOR = new RegExp(`[\\s;&|<>=,:${REDIRECTION_MARK}${COMMAND_BOUND}]+`, "u")

/** White space, which alone separates the tokens a redirection mark is looked for between. */
const WHITE_SPACE = /\s+/u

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

/**
 * The words one `command` of the normalised text writes: every word when it runs a writing program, by name or
 * by path, and otherwise the words of each token that follows a redirection mark.
 */
function writtenBy(command: string): string[] {
  const tokens = command.split(WHITE_SPACE).filter((token) => token.length > 0)
  const words = tokens.flatMap(wordsOf)
  if (words.some((word) => WRITING_PROGRAMS.has(basename(word)))) {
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
