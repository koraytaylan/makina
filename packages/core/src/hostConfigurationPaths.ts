/**
 * Host configuration under a checkout: the names from which OpenCode or Claude Code itself loads settings, programs
 * or code, declared once, and the one judgement of a path against them. No factory role writes such a path; a
 * person does. The evidence beside each name is the text of the installed hosts, OpenCode 2.2.6 and Claude Code
 * 2.1.337.
 *
 * A host looks a name up in the directory a session is located in, and OpenCode in every directory above it as
 * well. A role's session is located in its checkout's root, and once the work has landed a person may start a
 * session in any directory of it, so no name here is a name of the root alone: each is judged at any depth.
 *
 * The instruction documents a task is asked to change, `AGENTS.md` and `CLAUDE.md`, are not host configuration:
 * a host reads them into a model's context and runs nothing from them. Nor are the files of a Claude Code plugin
 * (`.claude-plugin`, `.lsp.json`): the host reads those only in a folder it was pointed at as a plugin, never by
 * looking in a session's directory, and in a repository that develops a plugin they are its source.
 */

import { sep } from "node:path"
import { refusalOf } from "./errorMessage.ts"
import { relativeInside } from "./planPaths.ts"

/** The Unicode form a name is compared in; a volume that folds case compares names in one form as well. */
const COMPOSED_FORM = "NFC"

/** The names a host reads as its own configuration: a file by its name, a directory with everything under it. */
const HOST_CONFIGURATION_NAMES: readonly string[] = [
  /**
   * OpenCode's project directory. `ConfigDiscovery.discover` looks for it in a location's directory and in every
   * directory above, `Config.load` reads its `opencode.json` and `opencode.jsonc`, and the configuration plugins
   * read its `plugin` and `plugins` (each `.ts` or `.js` file and each directory is imported into the host's own
   * process), `agent`, `agents`, `mode`, `modes`, `command`, `commands`, `skill` and `skills`. The directory is
   * watched: a change is loaded 100 ms later, in a running session.
   */
  ".opencode",
  /**
   * OpenCode's settings file, found and watched as `.opencode` is. Its `plugins` are imported into the host's
   * process, each `mcp.servers` entry of the local type is a command the host starts when the file is loaded, a
   * `formatter` is a command the host runs after a file tool writes, `shell` is the program the shell tool
   * starts, a `commands` template runs shell text when the command is called, and `references` of the Git type
   * are cloned.
   */
  "opencode.json",
  /** The same settings file under its other name; OpenCode reads both. */
  "opencode.jsonc",
  /**
   * Claude Code's project directory: `settings.json` and `settings.local.json` (hooks are commands the host
   * runs, `env`, permissions and the approval of a project's MCP servers), `agents`, `commands`, `skills` and
   * the rest. The settings files are watched and read again in a running session. OpenCode reads its `skills`
   * too, looked up as `.opencode` is.
   */
  ".claude",
  /** The directory OpenCode reads `skills` from beside `.claude`, looked up as `.opencode` is. */
  ".agents",
  /** Claude Code's project MCP servers: each is a command the host starts, read from a session's directory. */
  ".mcp.json",
  /**
   * The Git-ignored files Claude Code copies into a worktree it creates, read from the repository's root then.
   * It runs nothing, and is a setting of the host all the same.
   */
  ".worktreeinclude",
]

/**
 * A name as a volume that folds case compares it, so `OPENCODE.JSON` and a name spelled with a letter that folds
 * to an ASCII one (the long s, the dotless i) are the declared name. Every name is folded on every volume,
 * though the hosts read (OpenCode 2.2.6, Claude Code 2.1.337; 2.1.340 could not be read) do not load a
 * differently-cased name on a volume that tells cases apart:
 * - OpenCode's discovery lower-cases a directory's listing only to tell whether a name is present, and opens
 *   the name as declared (`join(dir, ".opencode")`, `join(dir, "opencode.json")`), so there a differently-cased
 *   entry counts as present and nothing is loaded from it; its watcher matches the declared names exactly.
 * - Claude Code opens `.claude`, `.mcp.json` and `.worktreeinclude` by exact joined paths. The list it matches
 *   without regard to case is its own list of protected names for write checks, not a loader.
 *
 * The folding is kept all the same: a name in doubt is protected, a volume that folds case makes the spellings
 * one entry, and a later host version may differ.
 */
function folded(name: string): string {
  return name.normalize(COMPOSED_FORM).toUpperCase().toLowerCase()
}

/**
 * The declared name that makes `target` host configuration of `checkout`, or undefined: the first directory or
 * file name of the path inside the checkout that is one, at any depth. Both paths are canonical, as the system
 * would open them, so a link, a `..` and a trailing slash are already taken (namedPathTargets); the checkout
 * itself and a path outside it are none, and the directories above the checkout are not read.
 */
function hostConfigurationName(target: string, checkout: string): string | undefined {
  const inside = relativeInside(checkout, target)
  if (inside === undefined) {
    return undefined
  }
  return declaredName(inside.split(sep))
}

/** The first declared name among path segments, compared after folding case; a segment is a name as written. */
function declaredName(segments: readonly string[]): string | undefined {
  const names = new Set(segments.map(folded))
  return HOST_CONFIGURATION_NAMES.find((name) => names.has(name))
}

/**
 * The declared name a repository-relative path, as a plan's touch writes it (always with `/`), names: the first
 * directory or file name among its segments that is host configuration, or undefined. Segments are compared as
 * written, so a glob segment such as `*` is no name.
 */
function hostConfigurationTouch(touch: string): string | undefined {
  return declaredName(touch.split("/"))
}

/**
 * The refusal a write to `path` gets when one of the places it may be opened (`targets`, canonical) is host
 * configuration of `checkout`, or undefined when none is. A write is a creation, a change, a removal or a rename
 * onto the path; a read is never refused here.
 */
function hostConfigurationRefusal(
  path: string,
  targets: readonly string[],
  checkout: string,
): string | undefined {
  const name = targets
    .map((target) => hostConfigurationName(target, checkout))
    .find((found) => found !== undefined)
  if (name === undefined) {
    return undefined
  }
  return refusalOf(
    `${path} is host configuration (${name}) in your checkout ${checkout}: OpenCode or Claude Code loads settings, programs or code from it, so no factory role creates, changes, removes or renames it; a person makes that change`,
  )
}

/**
 * The non-ASCII letters that fold to an ASCII one under the folding a declared name is compared in: the long s, the Kelvin sign and the dotless
 * i. A volume that folds case opens a declared name for any of them.
 */
const FOLDED_FORMS: Readonly<Record<string, string>> = {
  s: "ſ",
  k: "\u212A",
  i: "ı",
}

/** The characters a POSIX extended regular expression reads as syntax, each written with a backslash to mean itself. */
const REGULAR_EXPRESSION_SYNTAX: ReadonlySet<string> = new Set([..."\\^$.[]|()*?+{}"])

/** The quote, which a Seatbelt regular expression literal cannot hold, and so stands for as the pattern of any one character. */
const SEATBELT_LITERAL_DELIMITER = '"'

/** The pattern of any one character. */
const ANY_CHARACTER = "."

/** `character` as a pattern matching just that character. */
function literalPattern(character: string): string {
  if (character === SEATBELT_LITERAL_DELIMITER) {
    return ANY_CHARACTER
  }
  if (REGULAR_EXPRESSION_SYNTAX.has(character)) {
    return `\\${character}`
  }
  return character
}

/** `character` as a pattern matching it in either case, and in the other forms that fold to it. */
function foldedPattern(character: string): string {
  const upper = character.toUpperCase()
  if (upper === character) {
    return literalPattern(character)
  }
  const forms = [character, upper, FOLDED_FORMS[character]].filter((form) => form !== undefined)
  if (forms.length === 2) {
    return `[${forms.join("")}]`
  }
  return `(${forms.join("|")})`
}

/**
 * The pattern, a POSIX extended regular expression as a Seatbelt `regex` filter reads it, of every path inside
 * `root` that has a segment equal to a declared name: the root, any directories, one of the names, and anything
 * under it. The name is matched
 * as a volume that folds case matches it, each ASCII letter in both cases and each of s, k and
 * i also in its non-ASCII form; the root is matched as written, with every character that is syntax in a
 * regular expression escaped, and a quote, which no Seatbelt literal can hold, as any one character.
 */
function hostConfigurationPattern(root: string): string {
  const names = HOST_CONFIGURATION_NAMES.map((name) => [...name].map(foldedPattern).join("")).join(
    "|",
  )
  return `^${[...root].map(literalPattern).join("")}/(.*/)?(${names})(/.*)?$`
}

/** Trailing slashes stripped from a canonical base before joining a relative pattern. */
const TRAILING_SLASHES = /\/+$/u

/** Leading slashes stripped from a relative subpath before joining onto a canonical base. */
const LEADING_SLASHES = /^\/+/u

/** Case-insensitive subpath regex pattern for `relative` under canonical `base`, safe for Seatbelt. */
function caseFoldedSubpathPattern(base: string, relative: string): string {
  const cleanBase = base.replace(TRAILING_SLASHES, "")
  const cleanRelative = relative.replace(LEADING_SLASHES, "")
  return `^${[...cleanBase].map(literalPattern).join("")}/${[...cleanRelative].map(foldedPattern).join("")}(/.*)?$`
}

export {
  caseFoldedSubpathPattern,
  HOST_CONFIGURATION_NAMES,
  hostConfigurationName,
  hostConfigurationPattern,
  hostConfigurationRefusal,
  hostConfigurationTouch,
}
