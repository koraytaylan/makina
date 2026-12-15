import { posix } from "node:path"
import { COMMAND_BOUND, REDIRECTION_MARK, SUBSTITUTION_BOUND } from "./roleShellBounds.ts"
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
  "then",
  "do",
  "else",
  "elif",
  "if",
  "while",
  "until",
  "{",
  "coproc",
  "exec",
])
const OPTION_COMMAND_PREFIXES: ReadonlySet<string> = new Set(["command", "builtin"])
const BOUND_SEPARATORS = new RegExp(`[${COMMAND_BOUND}${SUBSTITUTION_BOUND}]`, "u")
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
  return bases.map((base) => posix.normalize(`${base}/${target}`))
}

/** Whether a word is one of the options `cd` takes before its directory. */
function isChangeDirectoryOption(word: string): boolean {
  return CHANGE_DIRECTORY_OPTIONS.has(word) || CHANGE_DIRECTORY_OPTION_CLUSTER.test(word)
}

function skipWrapperOptions(tokens: readonly string[], start: number): number {
  let index = start
  while (index < tokens.length && (tokens[index] ?? "").startsWith("-")) {
    const flag = tokens[index] ?? ""
    index += 1
    if (flag === "--") {
      return index
    }
  }
  return index
}

/** Index of the command word in a single delimited segment, skipping assignments/prefixes and `command`/`builtin` flags. */
function commandWordIndex(tokens: readonly string[]): number {
  let index = 0
  while (index < tokens.length) {
    const token = tokens[index] ?? ""
    if (token === REDIRECTION_MARK) {
      index += 2
    } else if (OPTION_COMMAND_PREFIXES.has(token)) {
      index = skipWrapperOptions(tokens, index + 1)
    } else if (LEADING_ASSIGNMENT.test(token) || COMMAND_PREFIXES.has(token)) {
      index += 1
    } else {
      return index
    }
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

/** Appends unique directory candidates to `bases` in discovery order, failing closed above `MAX_JUDGED_BASES`. */
function appendUniqueDirectories(
  bases: string[],
  seen: Set<string>,
  dirs: readonly string[],
): boolean {
  for (const dir of dirs) {
    if (!seen.has(dir)) {
      if (bases.length >= MAX_JUDGED_BASES) {
        return false
      }
      seen.add(dir)
      bases.push(dir)
    }
  }
  return true
}

/**
 * Computes directory-change count and candidate bases from command-position `cd`/`pushd` invocations in a
 * normalized command text (`COMMAND_BOUND` and `SUBSTITUTION_BOUND` separate commands, so non-command
 * arguments like `echo cd` are ignored while keeping sequence overflow bounds exact).
 */
function commandBasesFromText(
  text: string,
  cwd: string,
  home: string | undefined,
): { readonly changes: number; readonly bases: string[] | undefined } {
  const normalizedCwd = posix.normalize(cwd)
  const bases = [normalizedCwd]
  const seen = new Set(bases)
  let changes = 0
  for (const segment of text.split(BOUND_SEPARATORS)) {
    const cd = segmentCdTarget(segment)
    if (cd.present) {
      changes += 1
      if (changes >= MAX_JUDGED_BASES || bases.length >= MAX_JUDGED_BASES) {
        return { changes, bases: undefined }
      }
      const added = directoriesOf(cd.target, bases, home)
      if (added === undefined || !appendUniqueDirectories(bases, seen, added)) {
        return { changes, bases: undefined }
      }
    }
  }
  return { changes, bases }
}

export { CHANGE_DIRECTORY_COMMANDS, commandBasesFromText }
