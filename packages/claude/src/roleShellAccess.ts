/**
 * The role hook's static screen of a Bash command: it refuses a command that names protected state (role
 * bridge tokens and rules files, the main session's credential, the plugin's own code) in every spelling the
 * screen can read statically, without running anything. The command is normalised as bash reads it
 * (roleShellWords.ts), every word of the result is resolved against the checkout and each `cd` target and
 * canonicalised through symbolic links, a glob is also expanded against the directories it names (so a link the
 * glob matches is followed where bash follows it), and the whole text is searched for a protected path a word
 * split would not show, both as written and with quotes, escapes and operators dropped. A word the command
 * writes (roleShellWrites.ts) is also refused where it resolves to host configuration in the role's checkout.
 *
 * This is a screen, not a boundary, and no protection depends on it. The boundary is the platform's sandbox,
 * bubblewrap on Linux and Seatbelt on macOS: a role's shell runs only inside it, and it masks the same protected
 * paths, so a command the screen misses still cannot reach them. The screen only refuses early and in plain words.
 * The file tools never run a shell, so the screen never applies to them and they judge their own paths.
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
 * A word that is only an ancestor of protected state (`ls /home/user`) is not refused: the sandbox masks the state
 * inside it, and words are read from the whole text, so an ancestor refusal also caught an awk program's `/ /` and a
 * sed program's `//`, which no command meant as paths. A word longer than a file name or a path may be names no
 * path and is passed over for the same reason; the search of the whole text still covers it.
 */

import { errorCode, refusalReason } from "@makina/core/errorMessage.ts"
import { excerpt } from "@makina/core/excerpt.ts"
import { canonicalPath, canonicalPathFromBase } from "@makina/core/fsCanonicalPath.ts"
import { hostConfigurationRefusal } from "@makina/core/hostConfigurationPaths.ts"
import { findSequentially, mapBounded } from "@makina/core/sequential.ts"
import { commandBasesFromText } from "./roleShellBases.ts"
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
  reachesProtected,
  WILDCARD,
} from "./roleShellPaths.ts"
import {
  type ShellEnvironment,
  type ShellReading,
  shellNormalisedReadings,
} from "./roleShellWords.ts"
import { WORD_SEPARATOR, writtenWords } from "./roleShellWrites.ts"

/** The error code of a file name or a path longer than the system lets one be. */
const NAME_TOO_LONG = "ENAMETOOLONG"
/** The characters that continue a directory or file name, so a match ending before one is a longer name. */
const NAME_BOUNDARY_CHARACTER = /[\w.-]/u
/** The characters a squeezed text keeps: a name, a separator and a file name's dot. Quotes, escapes, operators and spaces go. */
const SQUEEZED_OUT = /[^\w./-]/gu

/** The protected assets and the checkout a screen judges one command against, all canonical where paths. */
interface Protection {
  readonly protectedPaths: readonly string[]
  readonly checkout: string | undefined
}

/** What one reading of a command is judged against: the protection, and the words the reading writes. */
interface ScreenContext extends Protection {
  readonly written: ReadonlySet<string>
}

/** One judged word: how a refusal names it, and whether its reading writes what it names. */
interface JudgedWord {
  readonly named: string
  readonly written: boolean
}

/** One candidate path under test: either absolute, or relative to an already-canonicalized base. */
interface CandidatePath {
  readonly word: string
  readonly candidate: string
  readonly canonicalBase?: string
  readonly relativeWord?: string
  readonly expandGlob?: boolean
}

/** Concurrency bound for word path canonicalizations and glob checks. */
const SCREEN_WORD_CONCURRENCY = 16

/** Resolves a literal path (absolute or relative to its pre-canonicalized base). */
function resolveLiteral(entry: CandidatePath, literal: string): Promise<string> {
  if (entry.canonicalBase !== undefined && entry.relativeWord !== undefined) {
    return canonicalPathFromBase(entry.canonicalBase, entry.relativeWord)
  }
  return canonicalPath(literal)
}

/** The refusal for one judged word, or undefined when the path it resolves to reaches no protected asset. */
async function wordRefusal(
  entry: CandidatePath,
  context: ScreenContext,
): Promise<string | undefined> {
  const { word, candidate } = entry
  const procRefusal = processTreeRefusal(candidate)
  if (procRefusal !== undefined) {
    return procRefusal
  }
  const named: JudgedWord = {
    named: excerpt(word, MAX_NAMED_WORD_CHARACTERS),
    written: context.written.has(word),
  }
  let wildcard: RegExpExecArray | null = null
  if (entry.expandGlob !== false) {
    wildcard = WILDCARD.exec(candidate)
  }
  // A glob is judged by the literal text before its first wildcard, which every match starts with.
  let literal = candidate
  let resolved: Promise<string>
  if (wildcard === null) {
    resolved = resolveLiteral(entry, literal)
  } else {
    literal = candidate.slice(0, wildcard.index)
    if (entry.canonicalBase !== undefined && entry.relativeWord !== undefined) {
      const relWildcard = WILDCARD.exec(entry.relativeWord)
      let relPrefix = entry.relativeWord
      if (relWildcard !== null) {
        relPrefix = entry.relativeWord.slice(0, relWildcard.index)
      }
      resolved = canonicalPathFromBase(entry.canonicalBase, relPrefix)
    } else {
      resolved = canonicalPath(literal)
    }
  }
  const literalRefusal = reachRefusal(named, await resolved, context)
  if (literalRefusal !== undefined || wildcard === null) {
    return literalRefusal
  }
  // The literal prefix cannot see a link a wildcard component matches, so each expansion is judged where it leads.
  return expansionRefusal(named, candidate, context)
}

/**
 * {@link wordRefusal}, or undefined for a word longer than a file name or a path may be, which names no path.
 * Every other failure propagates, that of a word holding a NUL among them: bash reads no word with one.
 */
async function nameableWordRefusal(
  entry: CandidatePath,
  context: ScreenContext,
): Promise<string | undefined> {
  try {
    return await wordRefusal(entry, context)
  } catch (error) {
    if (errorCode(error) === NAME_TOO_LONG) {
      return undefined
    }
    throw error
  }
}

/**
 * The refusal for a resolved path: one inside protected state, or host configuration of the role's checkout
 * that the command would write. Undefined for any other.
 */
function reachRefusal(word: JudgedWord, reach: string, context: Protection): string | undefined {
  const reached = context.protectedPaths.some((path) =>
    reachesProtected(reach, path, context.checkout),
  )
  if (reached) {
    return `${word.named} holds role state and is not reachable from this role`
  }
  if (!word.written || context.checkout === undefined) {
    return undefined
  }
  const refusal = hostConfigurationRefusal(word.named, [reach], context.checkout)
  if (refusal === undefined) {
    return undefined
  }
  return `${refusalReason(refusal)}; Bash may read it in a command that redirects no output to it and runs no program that writes or removes what it is given, where a command ends at an unquoted ;, &&, ||, |, & or new line`
}

/** The refusal for the paths a glob candidate expands to on disk, each judged where it resolves. */
async function expansionRefusal(
  named: JudgedWord,
  candidate: string,
  context: Protection,
): Promise<string | undefined> {
  const expansions = await globExpansions(candidate)
  if (expansions === undefined) {
    return `${named.named} expands to more paths than this role's screen judges (${MAX_GLOB_EXPANSIONS})`
  }
  const resolved = await mapBounded(expansions, SCREEN_WORD_CONCURRENCY, (expansion) =>
    canonicalPath(expansion),
  )
  for (const path of resolved) {
    const refusal = reachRefusal(named, path, context)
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
function textRefusal(text: string, context: Protection): string | undefined {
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

/** What one command is screened with: where it runs, what is protected and the values bash would expand. */
interface ScreenOptions {
  readonly cwd: string
  readonly protectedPaths: readonly string[]
  readonly checkout: string | undefined
  readonly environment: ShellEnvironment
  readonly canonicalProtectedPaths?: boolean
}

/**
 * The refusal for one reading of a command's normalised text, or undefined when it names no protected state and
 * writes, as far as its words tell, no host configuration.
 */
async function readingRefusal(
  reading: ShellReading,
  options: ScreenOptions,
  protection: Protection,
): Promise<string | undefined> {
  const { text, globWords } = reading
  const context: ScreenContext = { ...protection, written: writtenWords(text) }
  const { changes, bases } = commandBasesFromText(text, options.cwd, options.environment.HOME)
  if (changes >= MAX_JUDGED_BASES) {
    return `Bash changes directory ${changes} times, more than this role's screen judges (${MAX_JUDGED_BASES - 1})`
  }
  if (bases === undefined) {
    return `Bash changes directory in a way this role's screen cannot judge (at most ${MAX_JUDGED_BASES} directories, and only the cd options it knows)`
  }
  const canonicalBases = await Promise.all(bases.map((base) => canonicalPath(base)))
  const orderedWords = text.split(WORD_SEPARATOR).filter((word) => word.length > 0)
  const words = [...new Set(orderedWords)]
  if (words.length > MAX_JUDGED_WORDS) {
    return `Bash names ${words.length} words, more than this role's screen judges (${MAX_JUDGED_WORDS})`
  }
  const judged: CandidatePath[] = words.flatMap((word) => {
    const expandGlob = globWords.has(word)
    if (word.startsWith("/")) {
      return [{ word, candidate: word, expandGlob }]
    }
    return bases.map((base, index) => ({
      word,
      candidate: `${base}/${word}`,
      canonicalBase: canonicalBases[index],
      relativeWord: word,
      expandGlob,
    }))
  })
  if (judged.length > MAX_JUDGED_CANDIDATES) {
    return `Bash names ${judged.length} paths, more than this role's screen judges (${MAX_JUDGED_CANDIDATES})`
  }
  // A word is judged in parallel but checked in input order, so the first offending path keeps its specific reason.
  const refusals = await mapBounded(judged, SCREEN_WORD_CONCURRENCY, (entry) =>
    nameableWordRefusal(entry, context),
  )
  const named = refusals.find((refusal) => refusal !== undefined)
  if (named !== undefined) {
    return named
  }
  return textRefusal(text, context)
}

/**
 * The refusal for a Bash command that names protected state, or that would write host configuration in the
 * role's checkout where the screen can tell (roleShellWrites.ts), or undefined when the static screen finds none.
 * `cwd` is where the command runs; `checkout` is the role's own checkout (protected state that encloses it stays
 * reachable from it, as the file tools allow); `environment` supplies the values bash would expand. Each reading
 * of the command's text is judged. A word too long to name a path is passed over, and the whole text is still
 * searched; every other error propagates, so the hook refuses the call rather than letting an unjudged command
 * through.
 */
export async function protectedShellRefusal(
  command: string,
  options: ScreenOptions,
): Promise<string | undefined> {
  let checkout: string | undefined
  if (options.checkout !== undefined) {
    checkout = await canonicalPath(options.checkout)
  }
  let protectedPaths: readonly string[]
  if (options.canonicalProtectedPaths) {
    ;({ protectedPaths } = options)
  } else {
    protectedPaths = await Promise.all(options.protectedPaths.map((path) => canonicalPath(path)))
  }
  const protection: Protection = {
    protectedPaths,
    checkout,
  }
  const readings = shellNormalisedReadings(command, options.cwd, options.environment)
  return findSequentially(readings, (reading) => readingRefusal(reading, options, protection))
}
