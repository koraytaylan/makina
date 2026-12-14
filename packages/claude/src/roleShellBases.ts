import { COMMAND_BOUND, REDIRECTION_MARK } from "./roleShellBounds.ts"
import { MAX_JUDGED_BASES } from "./roleShellLimits.ts"

/** The options `cd` takes before its directory: physical, logical, error and extended-attribute modes, and the end of options. */
const CHANGE_DIRECTORY_OPTIONS: ReadonlySet<string> = new Set(["-L", "-P", "-e", "-@", "--"])
/** One cluster of those options, such as `-LP`, which bash also accepts. */
const CHANGE_DIRECTORY_OPTION_CLUSTER = /^-[LPe@]+$/u
/** Leading shell assignments (`VAR=value`) and reserved words that precede a command in the same segment. */
const LEADING_ASSIGNMENT = /^[A-Za-z_]\w*=/u
const COMMAND_PREFIXES: ReadonlySet<string> = new Set([
  "!",
  "time",
  "builtin",
  "command",
  "then",
  "do",
  "else",
  "{",
  "coproc",
])
const SEGMENT_SEPARATORS = new RegExp(`[\\s;&|<>=,${REDIRECTION_MARK}]+`, "u")
const WHITE_SPACE = /\s+/u

/** The commands whose argument changes the directory every later word resolves against. */
const CHANGE_DIRECTORY_COMMANDS = new Set(["cd", "pushd"])

/** The word a `cd` names as its directory, after the options that precede it. */
function changeDirectoryTarget(words: readonly string[], from: number): string | undefined {
  let at = from
  while (at < words.length && isChangeDirectoryOption(words[at] ?? "")) {
    at += 1
  }
  return words[at]
}

/**
 * The directories one `cd` target adds to the bases a command resolves against: the home directory for a bare
 * `cd`, `/` for `-`, the target itself when absolute, else the target under each base. Undefined for an option the
 * screen does not know, so the caller refuses the command rather than dropping a target.
 */
function directoriesOf(
  target: string | undefined,
  bases: readonly string[],
  home: string | undefined,
): string[] | undefined {
  if (target === undefined) {
    return [home ?? "/"]
  }
  if (target === "-") {
    return ["/"]
  }
  if (target.startsWith("-")) {
    return undefined
  }
  if (target.startsWith("/")) {
    return [target]
  }
  return bases.map((base) => `${base}/${target}`)
}

/** Whether a word is one of the options `cd` takes before its directory. */
function isChangeDirectoryOption(word: string): boolean {
  return CHANGE_DIRECTORY_OPTIONS.has(word) || CHANGE_DIRECTORY_OPTION_CLUSTER.test(word)
}

/** Index of the command word in a single `COMMAND_BOUND`-delimited segment, skipping assignments/prefixes. */
function commandWordIndex(tokens: readonly string[]): number {
  let index = 0
  while (index < tokens.length) {
    const token = tokens[index] ?? ""
    if (!(LEADING_ASSIGNMENT.test(token) || COMMAND_PREFIXES.has(token))) {
      return index
    }
    index += 1
  }
  return -1
}

/** Target word after a command-position `cd`/`pushd` in one segment, or `present: false` when none. */
function segmentCdTarget(
  segment: string,
): { readonly present: false } | { readonly present: true; readonly target: string | undefined } {
  const rawTokens = segment.trim().split(WHITE_SPACE).filter(Boolean)
  const headIndex = commandWordIndex(rawTokens)
  if (headIndex < 0) {
    return { present: false }
  }
  const head = rawTokens[headIndex]
  if (head === undefined || !CHANGE_DIRECTORY_COMMANDS.has(head)) {
    return { present: false }
  }
  const rest = rawTokens
    .slice(headIndex + 1)
    .flatMap((token) => token.split(SEGMENT_SEPARATORS).filter(Boolean))
  return { present: true, target: changeDirectoryTarget(rest, 0) }
}

/** Appends unique directory candidates to `bases` in discovery order. */
function appendUniqueDirectories(bases: string[], dirs: readonly string[]): void {
  for (const dir of dirs) {
    if (!bases.includes(dir)) {
      bases.push(dir)
    }
  }
}

/**
 * Computes directory-change count and candidate bases from command-position `cd`/`pushd` invocations in a
 * normalized command text (`COMMAND_BOUND` separates commands, so non-command arguments like `echo cd` are
 * ignored while keeping sequence overflow bounds exact).
 */
function commandBasesFromText(
  text: string,
  cwd: string,
  home: string | undefined,
): { readonly changes: number; readonly bases: string[] | undefined } {
  const bases = [cwd]
  let changes = 0
  for (const segment of text.split(COMMAND_BOUND)) {
    const cd = segmentCdTarget(segment)
    if (cd.present) {
      changes += 1
      const added = directoriesOf(cd.target, bases, home)
      if (changes >= MAX_JUDGED_BASES || bases.length >= MAX_JUDGED_BASES || added === undefined) {
        return { changes, bases: undefined }
      }
      appendUniqueDirectories(bases, added)
    }
  }
  return { changes, bases }
}

export { CHANGE_DIRECTORY_COMMANDS, commandBasesFromText }
