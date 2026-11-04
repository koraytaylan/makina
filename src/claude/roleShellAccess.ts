/**
 * The role hook's static screen of a Bash command: it refuses a command that names protected state (role
 * bridge tokens and rules files, the main session's credential, the plugin's own code) in every spelling the
 * screen can read statically, without running anything. The command is normalised as bash reads it
 * (roleShellWords.ts), every word of the result is resolved against the checkout and each `cd` target and
 * canonicalised through symbolic links, a glob or unknown expansion is judged by its literal prefix, and the
 * whole text is searched for a protected path a word split would not show.
 *
 * This is a screen, not a sandbox, and it does not close the following. Where bubblewrap is available it masks
 * the same protected paths for a command that passes the screen; the file tools never run a shell, so the
 * screen never applies to them and they judge their own paths.
 * - A value computed at run time is unknown: command substitution output, printf or echo decoding, arithmetic,
 *   `eval` of a built string, and a variable an earlier call of a persistent shell or the shell's own
 *   environment sets (the screen reads only the hook's environment and the command's own assignments).
 * - A file the command runs or sources can name protected state; the screen reads only the command text.
 * - A hard link to protected state made before the role started is not resolved, since realpath cannot follow it.
 * - `/proc/<process>` entries other than `root` and `cwd` (a `fd`, `map_files` or `environ` link) are not judged.
 * The screen over-refuses by design: a word that is an ancestor of protected state (`ls /home/user` when the state
 * lies under it) is refused, since a search of it would reach the state.
 */

import { excerpt } from "../excerpt.ts"
import { canonicalPath } from "../fsPath.ts"
import { inPathTree } from "../planPaths.ts"
import { findSequentially } from "../sequential.ts"
import { type ShellEnvironment, shellNormalisedText } from "./roleShellWords.ts"

/** The most distinct words one command may name before the screen refuses it unjudged. */
const MAX_JUDGED_WORDS = 2048
/** The most paths a command may resolve to, over its words and bases, before the screen refuses it unjudged. */
const MAX_JUDGED_CANDIDATES = 4096
/** The most directories the bases a command's relative words resolve against may hold. */
const MAX_JUDGED_BASES = 32
/** The characters of a named word a refusal quotes, so a long argument cannot flood the reason. */
const MAX_NAMED_WORD_CHARACTERS = 200
/** The character that opens a glob, so the text before it is the static prefix a match must start with. */
const WILDCARD = /[*?[]/u
/** Characters that separate two words in the normalised text. */
const WORD_SEPARATOR = /[\s;&|<>=,:]+/u
/** A character that may continue a name, so a protected path it precedes is only the tail of a longer one. */
const NAME_TAIL_CHARACTER = /[\w.]/u
/** The commands whose argument changes the directory every later word resolves against. */
const CHANGE_DIRECTORY_COMMANDS = new Set(["cd", "pushd"])
/** The `/proc` entries whose children reach another process's whole file tree or its working directory. */
const PROCESS_TREE_COMPONENTS = new Set(["root", "cwd"])
/** The index of the `/proc/<process>/<entry>` entry's component in a path split on `/`, after the leading empty one. */
const PROC_ENTRY_COMPONENT = 3

/** The protected assets and the checkout a screen judges one command against, all canonical where paths. */
interface ScreenContext {
  readonly protectedPaths: readonly string[]
  readonly checkout: string | undefined
}

/**
 * Whether a path reaches protected state: `inside` when the path lies in it (unless the state encloses the
 * role's own checkout and the path lies in that checkout), `traversal` when it is an ancestor that a search
 * would walk into. A glob is judged by its literal prefix, which every match starts with.
 */
function reachOf(
  reach: string,
  glob: boolean,
  protectedPath: string,
  checkout: string | undefined,
): "inside" | "traversal" | undefined {
  const encloses = isEnclosing(protectedPath, checkout)
  const inCheckout = checkout !== undefined && inPathTree(reach, checkout)
  if (inPathTree(reach, protectedPath) && !(encloses && inCheckout)) {
    return "inside"
  }
  if (glob && protectedPath.startsWith(reach)) {
    return "traversal"
  }
  if (!glob && inPathTree(protectedPath, reach)) {
    return "traversal"
  }
  return undefined
}

/** Whether protected state encloses the role's own checkout, which stays reachable from it. */
function isEnclosing(protectedPath: string, checkout: string | undefined): boolean {
  return checkout !== undefined && inPathTree(checkout, protectedPath)
}

/** The refusal for a word that names another process's root or working directory under `/proc`. */
function processTreeRefusal(candidate: string): string | undefined {
  const parts = candidate.split("/")
  if (parts[1] !== "proc" || parts.length <= PROC_ENTRY_COMPONENT) {
    return undefined
  }
  const entry = parts[PROC_ENTRY_COMPONENT] ?? ""
  if (PROCESS_TREE_COMPONENTS.has(entry) || WILDCARD.test(entry)) {
    return `${excerpt(candidate, MAX_NAMED_WORD_CHARACTERS)} reaches another process's file tree, which this role cannot read`
  }
  return undefined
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
  const glob = wildcard !== null
  // A glob is judged by the literal text before its first wildcard, which every match starts with.
  let literal = candidate
  if (wildcard !== null) {
    literal = candidate.slice(0, wildcard.index)
  }
  const reach = await canonicalPath(literal)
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

/**
 * The refusal for a protected path that appears in the normalised text where a word split cannot show it: a
 * quote or a code string's own punctuation surrounds it (`python -c "open('/path')"`). Every protected path the
 * checkout does not enclose is looked for, where it is not the tail of a longer name. A path the checkout
 * encloses is judged by its words, so the checkout stays usable.
 */
function textRefusal(text: string, context: ScreenContext): string | undefined {
  for (const protectedPath of context.protectedPaths) {
    if (!isEnclosing(protectedPath, context.checkout)) {
      const at = text.indexOf(protectedPath)
      if (at >= 0 && !NAME_TAIL_CHARACTER.test(text.charAt(at - 1))) {
        return `Bash names ${excerpt(protectedPath, MAX_NAMED_WORD_CHARACTERS)}, which holds role state and is not reachable from this role`
      }
    }
  }
  return undefined
}

/** The directories a command's relative words resolve against: the checkout, then each `cd` target. */
function commandBases(words: readonly string[], cwd: string, home: string | undefined): string[] {
  const bases = [cwd]
  words.forEach((word, index) => {
    if (!CHANGE_DIRECTORY_COMMANDS.has(word) || bases.length >= MAX_JUDGED_BASES) {
      return
    }
    const target = words[index + 1]
    if (target === undefined) {
      bases.push(home ?? "/")
      return
    }
    if (target.startsWith("-")) {
      bases.push("/")
      return
    }
    if (target.startsWith("/")) {
      bases.push(target)
      return
    }
    for (const base of [...bases]) {
      bases.push(`${base}/${target}`)
    }
  })
  return bases
}

/** The paths one word may resolve to: itself when absolute, else the word against each base. */
function candidatesOf(word: string, bases: readonly string[]): string[] {
  if (word.startsWith("/")) {
    return [word]
  }
  return bases.map((base) => `${base}/${word}`)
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
  const refusal = textRefusal(text, context)
  if (refusal !== undefined) {
    return refusal
  }
  const words = [...new Set(text.split(WORD_SEPARATOR).filter((word) => word.length > 0))]
  if (words.length > MAX_JUDGED_WORDS) {
    return `Bash names ${words.length} words, more than this role's screen judges (${MAX_JUDGED_WORDS})`
  }
  const bases = commandBases(words, options.cwd, options.environment.HOME)
  const judged = words.flatMap((word) =>
    candidatesOf(word, bases).map((candidate) => ({ word, candidate })),
  )
  if (judged.length > MAX_JUDGED_CANDIDATES) {
    return `Bash names ${judged.length} paths, more than this role's screen judges (${MAX_JUDGED_CANDIDATES})`
  }
  return findSequentially(judged, ({ word, candidate }) => wordRefusal(word, candidate, context))
}
