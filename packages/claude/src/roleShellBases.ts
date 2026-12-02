import { MAX_JUDGED_BASES } from "./roleShellLimits.ts"

/** The options `cd` takes before its directory: physical, logical, error and extended-attribute modes, and the end of options. */
const CHANGE_DIRECTORY_OPTIONS: ReadonlySet<string> = new Set(["-L", "-P", "-e", "-@", "--"])
/** One cluster of those options, such as `-LP`, which bash also accepts. */
const CHANGE_DIRECTORY_OPTION_CLUSTER = /^-[LPe@]+$/u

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
export function candidatesOf(word: string, bases: readonly string[]): string[] {
  if (word.startsWith("/")) {
    return [word]
  }
  return bases.map((base) => `${base}/${word}`)
}

/** The commands whose argument changes the directory every later word resolves against. */
export const CHANGE_DIRECTORY_COMMANDS = new Set(["cd", "pushd"])

/**
 * The directories a command's relative words resolve against: the checkout, then each `cd` target. Returns
 * undefined when the screen cannot judge the command: more directory changes than its bases hold, or a
 * `cd` option it does not know. The caller refuses such a command rather than dropping a target.
 */
export function commandBases(
  words: readonly string[],
  cwd: string,
  home: string | undefined,
): string[] | undefined {
  const bases = [cwd]
  for (let index = 0; index < words.length; index += 1) {
    if (CHANGE_DIRECTORY_COMMANDS.has(words[index] ?? "")) {
      if (bases.length >= MAX_JUDGED_BASES) {
        return undefined
      }
      const added = directoriesOf(changeDirectoryTarget(words, index + 1), bases, home)
      if (added === undefined) {
        return undefined
      }
      bases.push(...added)
    }
  }
  return bases
}
