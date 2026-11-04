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
 *   variable an earlier call of a persistent shell or the shell's own environment sets (the screen reads only
 *   the hook's environment and the command's own assignments).
 * - A file the command runs or sources can name protected state; the screen reads only the command text.
 * - A hard link to protected state made before the role started is not resolved, since realpath cannot follow it.
 * - A recursive search or copy that follows a link already in the checkout (`find -L`, `grep -R`, `tar -h`) reaches
 *   what the link names; the screen judges the words it is given, not the tree it walks.
 * - The role's own `/proc/self` entries other than the refused ones (`environ`, `maps`, `status`) are not judged, and
 *   a process's `fd`, `fdinfo` and `map_files` are refused for every process, since a descriptor may open state.
 * The screen over-refuses by design: a word that is an ancestor of protected state (`ls /home/user` when the state
 * lies under it) is refused, since a search of it would reach the state.
 */

import { readdir } from "node:fs/promises"
import { excerpt } from "../excerpt.ts"
import { canonicalPath, unlessAbsent } from "../fsPath.ts"
import { inPathTree } from "../planPaths.ts"
import { findSequentially } from "../sequential.ts"
import { type ShellEnvironment, shellNormalisedText } from "./roleShellWords.ts"

/** The most distinct words one command may name before the screen refuses it unjudged. */
const MAX_JUDGED_WORDS = 2048
/** The most paths one glob word may expand to on disk, over every directory it walks, before the screen refuses it. */
const MAX_GLOB_EXPANSIONS = 4096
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
/** The characters that continue a directory or file name, so a match ending before one is a longer name. */
const NAME_BOUNDARY_CHARACTER = /[\w.-]/u
/** The commands whose argument changes the directory every later word resolves against. */
const CHANGE_DIRECTORY_COMMANDS = new Set(["cd", "pushd"])
/** The `/proc` entries whose children reach another process's whole file tree or its working directory. */
const PROCESS_TREE_COMPONENTS = new Set(["root", "cwd"])
/** The `/proc` entries that read another process's memory, environment, mappings or threads. */
const PRIVATE_PROCESS_ENTRIES = new Set([
  "environ",
  "mem",
  "maps",
  "smaps",
  "pagemap",
  "auxv",
  "syscall",
  "stack",
])
/** The `/proc` entries that open another process's descriptors or mapped files, which no process may reach. */
const DESCRIPTOR_PROCESS_ENTRIES = new Set(["fd", "fdinfo", "map_files"])
/** The `/proc` component that names the process a path reads, `self` being the reading process itself. */
const PROC_PROCESS_COMPONENT = 2
/** The index of the `/proc/<process>/<entry>` entry's component in a path split on `/`, after the leading empty one. */
const PROC_ENTRY_COMPONENT = 3
/** The characters a squeezed text keeps: a name, a separator and a file name's dot. Quotes, escapes, operators and spaces go. */
const SQUEEZED_OUT = /[^\w./-]/gu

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

/**
 * The refusal for a word under `/proc` that reaches another process's file tree (a `root` or `cwd` link at any
 * depth, so a thread directory's too), its memory or environment, or a descriptor of any process. A wildcard in
 * the entry or the process names one a glob may match, so it is judged as another process.
 */
function processTreeRefusal(candidate: string): string | undefined {
  const parts = candidate.split("/")
  if (parts[1] !== "proc" || parts.length <= PROC_ENTRY_COMPONENT) {
    return undefined
  }
  const named = excerpt(candidate, MAX_NAMED_WORD_CHARACTERS)
  const entry = parts[PROC_ENTRY_COMPONENT] ?? ""
  if (WILDCARD.test(entry)) {
    return `${named} reaches another process's file tree, which this role cannot read`
  }
  const process = parts[PROC_PROCESS_COMPONENT] ?? ""
  const foreign = process !== "self"
  for (const part of parts.slice(PROC_ENTRY_COMPONENT)) {
    if (PROCESS_TREE_COMPONENTS.has(part)) {
      return `${named} reaches another process's file tree, which this role cannot read`
    }
    if (DESCRIPTOR_PROCESS_ENTRIES.has(part)) {
      return `${named} reads another process's descriptors, which this role cannot read`
    }
    if (PRIVATE_PROCESS_ENTRIES.has(part) && (foreign || parts.includes("task"))) {
      return `${named} reads another process's memory or environment, which this role cannot read`
    }
  }
  return undefined
}

/** A regular expression source for one glob component, reading `*`, `?` and a `[...]` class as bash does. */
function componentPattern(component: string): RegExp {
  let source = ""
  for (let i = 0; i < component.length; i++) {
    const c = component.charAt(i)
    if (c === "*") {
      source += ".*"
    } else if (c === "?") {
      source += "."
    } else if (c === "[" && component.indexOf("]", i + 2) >= 0) {
      const close = component.indexOf("]", i + 2)
      const body = component.slice(i + 1, close)
      source += `[${body.startsWith("!") ? `^${body.slice(1)}` : body}]`
      i = close
    } else {
      source += c.replace(/[$()*+.?[\\\]^{|}]/gu, "\\$&")
    }
  }
  return new RegExp(`^${source}$`, "su")
}

/**
 * Every path a glob candidate expands to on disk: each wildcard component is matched against the entries of the
 * directories the paths so far name, so a link the glob matches is followed where bash follows it; a literal
 * component is appended as written. Undefined when the expansion exceeds {@link MAX_GLOB_EXPANSIONS}.
 */
function globExpansions(candidate: string): Promise<string[] | undefined> {
  const [root = "", ...components] = candidate.split("/")
  return components.reduce<Promise<string[] | undefined>>(
    async (paths, component) => {
      const bases = await paths
      return bases === undefined ? undefined : expandComponent(bases, component)
    },
    Promise.resolve([root]),
  )
}

/** The entries of the directory a base names, or none when the base is not a directory. */
function entriesOf(base: string): Promise<string[]> {
  return unlessAbsent(readdir(base === "" ? "/" : base), [])
}

/**
 * The paths one glob component extends each of `bases` to: every entry of each base that the component's pattern
 * matches, or the component appended as written. Undefined past {@link MAX_GLOB_EXPANSIONS}.
 */
async function expandComponent(
  bases: readonly string[],
  component: string,
): Promise<string[] | undefined> {
  if (!WILDCARD.test(component)) {
    const literal = bases.map((base) => `${base}/${component}`)
    return literal.length > MAX_GLOB_EXPANSIONS ? undefined : literal
  }
  const pattern = componentPattern(component)
  const listings = await Promise.all(bases.map((base) => entriesOf(base)))
  const matched = bases.flatMap((base, index) =>
    (listings[index] ?? [])
      .filter((entry) => pattern.test(entry))
      .map((entry) => `${base}/${entry}`),
  )
  return matched.length > MAX_GLOB_EXPANSIONS ? undefined : matched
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
  const literal = wildcard === null ? candidate : candidate.slice(0, wildcard.index)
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

/** The options `cd` takes before its directory: physical, logical, error and extended-attribute modes, and the end of options. */
const CHANGE_DIRECTORY_OPTIONS: ReadonlySet<string> = new Set(["-L", "-P", "-e", "-@", "--"])
/** One cluster of those options, such as `-LP`, which bash also accepts. */
const CHANGE_DIRECTORY_OPTION_CLUSTER = /^-[LPe@]+$/u

/**
 * The directories a command's relative words resolve against: the checkout, then each `cd` target. Returns
 * undefined when the screen cannot judge the command: more directory changes than its bases hold, or a
 * `cd` option it does not know. The caller refuses such a command rather than dropping a target.
 */
function commandBases(
  words: readonly string[],
  cwd: string,
  home: string | undefined,
): string[] | undefined {
  const bases = [cwd]
  for (let index = 0; index < words.length; index += 1) {
    if (!CHANGE_DIRECTORY_COMMANDS.has(words[index] ?? "")) {
      continue
    }
    if (bases.length >= MAX_JUDGED_BASES) {
      return undefined
    }
    const added = directoriesOf(changeDirectoryTarget(words, index + 1), bases, home)
    if (added === undefined) {
      return undefined
    }
    bases.push(...added)
  }
  return bases
}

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
