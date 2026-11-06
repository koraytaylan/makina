/**
 * The role hook's static screen of a Bash command: it refuses a command that names protected state (role
 * bridge tokens and rules files, the main session's credential, the plugin's own code) in every spelling the
 * screen can read statically, without running anything. The command is normalised as bash reads it
 * (roleShellWords.ts), every word of the result is resolved against the checkout and each `cd` target and
 * canonicalised through symbolic links, a glob is also expanded against the directories it names (so a link the
 * glob matches is followed where bash follows it), and the whole text is searched for a protected path a word
 * split would not show, both as written and with quotes, escapes and operators dropped.
 *
 * This is a screen, not a boundary, and no protection depends on it. The boundary is bubblewrap: a role's shell
 * runs only inside its sandbox, which masks the same protected paths, so a command the screen misses still
 * cannot reach them. The screen only refuses early and in plain words. The file tools never run a shell, so the
 * screen never applies to them and they judge their own paths.
 *
 * The screen does not close the following. The sandbox masks the state each of them would reach, and the role start
 * refuses a hard link from a writable tree to protected state (roleHardLinks.ts), so none of them depends on the screen.
 * - A value computed at run time is unknown: command substitution output, printf or echo decoding, arithmetic,
 *   `eval` of a built string, a path a script builds in an interpreter's code from relative pieces, and a
 *   variable an earlier call of a persistent shell or the shell's own startup sets (the screen reads only the
 *   environment the rules file records and the command's own assignments).
 * - A file the command runs or sources can name protected state; the screen reads only the command text.
 * - A hard link to protected state made before the role started is not resolved, since realpath cannot follow it.
 * - A recursive search or copy that follows a link already in the checkout (`find -L`, `grep -R`, `tar -h`) reaches
 *   what the link names; the screen judges the words it is given, not the tree it walks.
 * - The role's own `/proc/self` entries other than the refused ones (`environ`, `maps`, `status`) are not judged, and
 *   a process's `fd`, `fdinfo` and `map_files` are refused for every process, since a descriptor may open state.
 * The screen over-refuses by design: a word that is an ancestor of protected state (`ls /home/user` when the state
 * lies under it) is refused, since a search of it would reach the state.
 */

import { excerpt } from "../excerpt.ts"
import { canonicalPath } from "../fsCanonicalPath.ts"
import { findSequentially } from "../sequential.ts"
import { CHANGE_DIRECTORY_COMMANDS, candidatesOf, commandBases } from "./roleShellBases.ts"
import {
  MAX_GLOB_EXPANSIONS,
  MAX_JUDGED_BASES,
  MAX_JUDGED_CANDIDATES,
  MAX_JUDGED_WORDS,
  MAX_NAMED_WORD_CHARACTERS,
} from "./roleShellLimits.ts"
import {
  globExpansions,
  isEnclosing,
  processTreeRefusal,
  reachOf,
  WILDCARD,
} from "./roleShellPaths.ts"
import { type ShellEnvironment, shellNormalisedText } from "./roleShellWords.ts"

/** Characters that separate two words in the normalised text. */
const WORD_SEPARATOR = /[\s;&|<>=,:]+/u
/** The characters that continue a directory or file name, so a match ending before one is a longer name. */
const NAME_BOUNDARY_CHARACTER = /[\w.-]/u
/** The characters a squeezed text keeps: a name, a separator and a file name's dot. Quotes, escapes, operators and spaces go. */
const SQUEEZED_OUT = /[^\w./-]/gu

/** The protected assets and the checkout a screen judges one command against, all canonical where paths. */
interface ScreenContext {
  readonly protectedPaths: readonly string[]
  readonly checkout: string | undefined
}

/** The refusal for one judged word, or undefined when the path it resolves to reaches no protected asset. */
async function wordRefusal(
  word: string,
  candidate: string,
  context: ScreenContext,
): Promise<string | undefined> {
  const procRefusal = processTreeRefusal(candidate)
  if (procRefusal !== undefined) {
    return procRefusal
  }
  const named = excerpt(word, MAX_NAMED_WORD_CHARACTERS)
  const wildcard = WILDCARD.exec(candidate)
  // A glob is judged by the literal text before its first wildcard, which every match starts with.
  let literal = candidate
  if (wildcard !== null) {
    literal = candidate.slice(0, wildcard.index)
  }
  const literalRefusal = reachRefusal(
    named,
    await canonicalPath(literal),
    wildcard !== null,
    context,
  )
  if (literalRefusal !== undefined || wildcard === null) {
    return literalRefusal
  }
  // The literal prefix cannot see a link a wildcard component matches, so each expansion is judged where it leads.
  return expansionRefusal(named, candidate, context)
}

/** The refusal a resolved path's reach to protected state gives, or undefined when the reach is clear of it. */
function reachRefusal(
  named: string,
  reach: string,
  glob: boolean,
  context: ScreenContext,
): string | undefined {
  for (const protectedPath of context.protectedPaths) {
    const kind = reachOf(reach, glob, protectedPath, context.checkout)
    if (kind === "inside") {
      return `${named} holds role state and is not reachable from this role`
    }
    if (kind === "traversal") {
      return `${named} contains role state and is not searchable from this role`
    }
  }
  return undefined
}

/** The refusal for the paths a glob candidate expands to on disk, each judged where it resolves. */
async function expansionRefusal(
  named: string,
  candidate: string,
  context: ScreenContext,
): Promise<string | undefined> {
  const expansions = await globExpansions(candidate)
  if (expansions === undefined) {
    return `${named} expands to more paths than this role's screen judges (${MAX_GLOB_EXPANSIONS})`
  }
  const resolved = await Promise.all(expansions.map((expansion) => canonicalPath(expansion)))
  for (const path of resolved) {
    const refusal = reachRefusal(named, path, false, context)
    if (refusal !== undefined) {
      return refusal
    }
  }
  return undefined
}

/**
 * The refusal for a protected path that appears in the normalised text where a word split cannot show it: a
 * quote or a code string's own punctuation surrounds it (`python -c "open('/path')"`), or the path is split by
 * quotes, escapes or operators (`sh -c 'cat /state/r"o"le/x'`, `open('/a'+'/b')`), which the squeezed text rejoins.
 * Every protected path the checkout does not enclose is looked for, where it is not the tail of a longer name. A
 * path the checkout encloses is judged by its words, so the checkout stays usable.
 */
function textRefusal(text: string, context: ScreenContext): string | undefined {
  const flat = squeezed(text)
  for (const protectedPath of context.protectedPaths) {
    if (
      !isEnclosing(protectedPath, context.checkout) &&
      (namesPath(text, protectedPath) || rejoins(flat, squeezed(protectedPath)))
    ) {
      return `Bash names ${excerpt(protectedPath, MAX_NAMED_WORD_CHARACTERS)}, which holds role state and is not reachable from this role`
    }
  }
  return undefined
}

/** The text with every character a path cannot carry dropped, so a path split by quotes or operators rejoins. */
function squeezed(text: string): string {
  return text.replace(SQUEEZED_OUT, "")
}

/**
 * Whether a squeezed `needle` occurs in a squeezed `haystack`. The squeeze drops the characters that marked where a
 * name begins, so no tail check applies: a longer name that ends in the path is refused with it.
 */
function rejoins(haystack: string, needle: string): boolean {
  return needle.length > 0 && haystack.includes(needle)
}

/** Whether `needle` occurs in `haystack` where it is not the tail of a longer name. */
function namesPath(haystack: string, needle: string): boolean {
  if (needle.length === 0) {
    return false
  }
  for (let at = haystack.indexOf(needle); at >= 0; at = haystack.indexOf(needle, at + 1)) {
    const before = haystack.charAt(at - 1)
    const after = haystack.charAt(at + needle.length)
    if (!(NAME_BOUNDARY_CHARACTER.test(before) || NAME_BOUNDARY_CHARACTER.test(after))) {
      return true
    }
  }
  return false
}

/**
 * The refusal for a Bash command that names protected state, or undefined when the static screen finds none.
 * `cwd` is where the command runs; `checkout` is the role's own checkout (protected state that encloses it stays
 * reachable from it, as the file tools allow); `environment` supplies the values bash would expand. Every error
 * propagates, so the hook refuses the call rather than letting an unjudged command through.
 */
export async function protectedShellRefusal(
  command: string,
  options: {
    readonly cwd: string
    readonly protectedPaths: readonly string[]
    readonly checkout: string | undefined
    readonly environment: ShellEnvironment
  },
): Promise<string | undefined> {
  let checkout: string | undefined
  if (options.checkout !== undefined) {
    checkout = await canonicalPath(options.checkout)
  }
  const context: ScreenContext = {
    protectedPaths: await Promise.all(options.protectedPaths.map((path) => canonicalPath(path))),
    checkout,
  }
  const text = shellNormalisedText(command, options.cwd, options.environment)
  const orderedWords = text.split(WORD_SEPARATOR).filter((word) => word.length > 0)
  const changes = orderedWords.filter((word) => CHANGE_DIRECTORY_COMMANDS.has(word)).length
  if (changes >= MAX_JUDGED_BASES) {
    return `Bash changes directory ${changes} times, more than this role's screen judges (${MAX_JUDGED_BASES - 1})`
  }
  // Bases come from every word in order, so a later `cd` cannot hide behind an earlier one.
  const bases = commandBases(orderedWords, options.cwd, options.environment.HOME)
  if (bases === undefined) {
    return `Bash changes directory in a way this role's screen cannot judge (at most ${MAX_JUDGED_BASES} directories, and only the cd options it knows)`
  }
  const words = [...new Set(orderedWords)]
  if (words.length > MAX_JUDGED_WORDS) {
    return `Bash names ${words.length} words, more than this role's screen judges (${MAX_JUDGED_WORDS})`
  }
  const judged = words.flatMap((word) =>
    candidatesOf(word, bases).map((candidate) => ({ word, candidate })),
  )
  if (judged.length > MAX_JUDGED_CANDIDATES) {
    return `Bash names ${judged.length} paths, more than this role's screen judges (${MAX_JUDGED_CANDIDATES})`
  }
  // A word is judged before the whole text, so a path a word names gets its specific reason; the text catches the rest.
  const named = await findSequentially(judged, ({ word, candidate }) =>
    wordRefusal(word, candidate, context),
  )
  if (named !== undefined) {
    return named
  }
  return textRefusal(text, context)
}
