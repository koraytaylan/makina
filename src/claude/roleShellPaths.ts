import { readdir } from "node:fs/promises"
import { excerpt } from "../excerpt.ts"
import { unlessAbsent } from "../fsPath.ts"
import { inPathTree } from "../planPaths.ts"
import { MAX_GLOB_EXPANSIONS, MAX_NAMED_WORD_CHARACTERS } from "./roleShellLimits.ts"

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

/** The characters with a syntax of their own inside a regular expression class. */
const CLASS_SYNTAX = /[-\\\]^[]/u

/** One regular expression class member spelled literally. */
function classLiteral(character: string): string {
  return character.replace(CLASS_SYNTAX, "\\$&")
}

/** One bracket character at `index`, a backslash taking the next as a literal, and the index after it. */
function bracketCharacter(
  characters: readonly string[],
  index: number,
): { character: string; next: number } {
  const character = characters[index] ?? ""
  const escaped = characters[index + 1]
  if (character === "\\" && escaped !== undefined) {
    return { character: escaped, next: index + 2 }
  }
  return { character, next: index + 1 }
}

/**
 * The regular expression source of a glob bracket's `body`. Each member is rebuilt from its own characters, so a
 * body no regular expression accepts cannot throw: a reversed range matches nothing, as bash reads it, while the
 * rest of the bracket still matches.
 */
function bracketSource(body: string): string {
  const characters = Array.from(body.replace(NEGATION_PREFIX, ""))
  let source = ""
  let index = 0
  while (index < characters.length) {
    const low = bracketCharacter(characters, index)
    index = low.next
    if (characters[index] === "-" && index + 1 < characters.length) {
      const high = bracketCharacter(characters, index + 1)
      index = high.next
      if (compareCodePoints(low.character, high.character) <= 0) {
        source += `${classLiteral(low.character)}-${classLiteral(high.character)}`
      }
    } else {
      source += classLiteral(low.character)
    }
  }
  if (NEGATION_PREFIX.test(body)) {
    return `[^${source}]`
  }
  return `[${source}]`
}

/** The order of two single characters by code point, the order a regular expression range must keep. */
function compareCodePoints(left: string, right: string): number {
  return (left.codePointAt(0) ?? 0) - (right.codePointAt(0) ?? 0)
}

/** A regular expression source for one glob component, reading `*`, `?` and a `[...]` class as bash does. */
function componentPattern(component: string): RegExp {
  let source = ""
  for (let i = 0; i < component.length; i += 1) {
    const c = component.charAt(i)
    if (c === "*") {
      source += ".*"
    } else if (c === "?") {
      source += "."
    } else if (c === "[" && component.indexOf("]", i + 2) >= 0) {
      const close = component.indexOf("]", i + 2)
      const body = component.slice(i + 1, close)
      source += bracketSource(body)
      i = close
    } else {
      source += c.replace(/[$()*+.?[\\\]^{|}]/gu, "\\$&")
    }
  }
  return new RegExp(`^${source}$`, "su")
}

/** The entries of the directory a base names, or none when the base is not a directory. */
function entriesOf(base: string): Promise<string[]> {
  return unlessAbsent(readdir(base || "/"), [])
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
    if (literal.length > MAX_GLOB_EXPANSIONS) {
      return undefined
    }
    return literal
  }
  const pattern = componentPattern(component)
  const listings = await Promise.all(bases.map((base) => entriesOf(base)))
  const matched = bases.flatMap((base, index) =>
    (listings[index] ?? [])
      .filter((entry) => pattern.test(entry))
      .map((entry) => `${base}/${entry}`),
  )
  if (matched.length > MAX_GLOB_EXPANSIONS) {
    return undefined
  }
  return matched
}

/** The character that opens a glob, so the text before it is the static prefix a match must start with. */
/** The leading `!` or `^` of a bracket expression, which a glob reads as a negation. */
const NEGATION_PREFIX = /^[!^]/u

export const WILDCARD = /[*?[]/u

/**
 * Whether a path reaches protected state: `inside` when the path lies in it (unless the state encloses the
 * role's own checkout and the path lies in that checkout), `traversal` when it is an ancestor that a search
 * would walk into. A glob is judged by its literal prefix, which every match starts with.
 */
export function reachOf(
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
export function isEnclosing(protectedPath: string, checkout: string | undefined): boolean {
  return checkout !== undefined && inPathTree(checkout, protectedPath)
}

/**
 * The refusal for a word under `/proc` that reaches another process's file tree (a `root` or `cwd` link at any
 * depth, so a thread directory's too), its memory or environment, or a descriptor of any process. A wildcard in
 * the entry or the process names one a glob may match, so it is judged as another process.
 */
export function processTreeRefusal(candidate: string): string | undefined {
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

/**
 * Every path a glob candidate expands to on disk: each wildcard component is matched against the entries of the
 * directories the paths so far name, so a link the glob matches is followed where bash follows it; a literal
 * component is appended as written. Undefined when the expansion exceeds {@link MAX_GLOB_EXPANSIONS}.
 */
export function globExpansions(candidate: string): Promise<string[] | undefined> {
  const [root = "", ...components] = candidate.split("/")
  return components.reduce<Promise<string[] | undefined>>(
    async (paths, component) => {
      const bases = await paths
      if (bases === undefined) {
        return
      }
      return expandComponent(bases, component)
    },
    Promise.resolve([root]),
  )
}
