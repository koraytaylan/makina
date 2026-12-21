/**
 * The host's judgement of whether work a role did changes host configuration (see hostConfigurationPaths.ts):
 * among paths, in what a commit range differs, in a checkout's uncommitted changes and in what a branch brings
 * past its merge base with another. The file tools and the sandbox refuse the write itself; this is what the
 * host asks wherever it takes a role's work in, because a role can put such a path into a commit with Git
 * plumbing without ever writing the file. Each read passes `--no-renames`, so a rename names both its old and
 * its new path, and none depends on the person's `diff.*` configuration.
 */
import { join } from "node:path"
import { compareCodeUnits } from "./compare.ts"
import { refusalOf } from "./errorMessage.ts"
import { excerpt } from "./excerpt.ts"
import { git, shortOid } from "./git.ts"
import { exitFailure } from "./gitProcess.ts"
import { OBJECT_ID_PATTERN, revParse } from "./gitRepository.ts"
import { diffNameOnly, uncommittedPaths } from "./gitStatus.ts"
import { NO_MERGE_BASE_EXIT_CODE } from "./gitTree.ts"
import { hostConfigurationName } from "./hostConfigurationPaths.ts"

/** The paths a refusal names before it counts the rest. */
const MAX_NAMED_PATHS = 8

/** The longest list of paths a refusal quotes, so a path of an absurd length cannot swell it. */
const MAX_NAMED_CHARACTERS = 1000

/** The repository-relative `paths` that are host configuration of `checkout`, each once, in code unit order. */
function hostConfigurationAmong(checkout: string, paths: readonly string[]): string[] {
  return [...new Set(paths)]
    .filter((path) => hostConfigurationName(join(checkout, path), checkout) !== undefined)
    .toSorted(compareCodeUnits)
}

/** The host configuration paths that differ between the trees of commits `from` and `to`. */
async function hostConfigurationCommitted(
  checkout: string,
  from: string,
  to: string,
): Promise<string[]> {
  return hostConfigurationAmong(
    checkout,
    await diffNameOnly(checkout, ["--no-renames", from, to, "--"]),
  )
}

/** The host configuration paths among the uncommitted changes of `checkout`, untracked files included. */
async function hostConfigurationUncommitted(checkout: string): Promise<string[]> {
  return hostConfigurationAmong(checkout, await uncommittedPaths(checkout))
}

/** Judge configuration and task scope from the same two listings, even for paths changed in both. */
async function checkoutChangesSince(checkout: string, base: string) {
  const [committed, pending] = await Promise.all([
    diffNameOnly(checkout, ["--no-renames", base, "HEAD", "--"]),
    uncommittedPaths(checkout),
  ])
  const changed = [...committed, ...pending]
  return { changed, configuration: hostConfigurationAmong(checkout, changed) }
}

/**
 * The words that refuse a task's changes outside its scope: its host configuration paths first, then the rest as
 * outside the task's `touches`. Neither sentence is given when nothing is named for it.
 */
function taskScopeRefusal(
  checkout: string,
  outside: readonly string[],
  touches: readonly string[],
): string {
  const host = new Set(hostConfigurationAmong(checkout, outside))
  const sentences: string[] = []
  if (host.size > 0) {
    sentences.push(
      `Changes to host configuration are refused: ${hostConfigurationRule([...host])}. Undo them: restore each path to what the task started from, in the index and in any commit you made; if the task cannot be done without such a change, report that as a blocker.`,
    )
  }
  const rest = outside.filter((path) => !host.has(path))
  if (rest.length > 0) {
    sentences.push(
      `Changes outside this task's touches are refused: ${rest.join(", ")}. Edit only the exact files in touches (${touches.join(", ")}); a task that needs another file is under-scoped, so report it as a blocker.`,
    )
  }
  return sentences.join(" ")
}

/**
 * The one best common ancestor of `base` and `head`, as an object id.
 * @throws {Error} A refusal naming both commits when they have no merge base or more than one, so what `head`
 * brings cannot be told.
 */
async function singleMergeBase(checkout: string, base: string, head: string): Promise<string> {
  // merge-base itself verifies the pinned commits. Only symbolic names need resolving.
  const baseOid = (OBJECT_ID_PATTERN.test(base) && base) || (await revParse(checkout, base))
  const headOid = (OBJECT_ID_PATTERN.test(head) && head) || (await revParse(checkout, head))
  const args = ["merge-base", "--all", baseOid, headOid]
  const result = await git(checkout, args)
  const bases = result.stdout.split("\n").filter(Boolean)
  const [only] = bases
  if (result.code === 0 && bases.length === 1 && only !== undefined) {
    return only
  }
  const none =
    result.code === NO_MERGE_BASE_EXIT_CODE && bases.length === 0 && !result.stderr.trim()
  if (result.code !== 0 && !none) {
    throw exitFailure(args, checkout, result)
  }
  throw new Error(
    refusalOf(
      `${base} at ${shortOid(baseOid)} and ${head} at ${shortOid(headOid)} have ${bases.length} merge bases, so the host cannot tell what ${head} changes`,
    ),
  )
}

/**
 * The host configuration paths `head` brings: what differs from the merge base of `base` and `head` to `head`,
 * never what `base` gained meanwhile.
 * @throws {Error} The refusal of {@link singleMergeBase}.
 */
async function hostConfigurationSince(
  checkout: string,
  base: string,
  head: string,
): Promise<string[]> {
  return hostConfigurationCommitted(checkout, await singleMergeBase(checkout, base, head), head)
}

/**
 * Why a repair's pass is rejected when its architect committed host configuration in `checkout` since
 * commit `remembered`, the head before the repair's first pass, or undefined when the head is unmoved or
 * the commits since hold none. The range always starts at `remembered`, so a later commit that removes
 * the change clears it.
 */
async function repairCommittedHostConfiguration(
  checkout: string,
  remembered: string,
): Promise<string | undefined> {
  const head = await revParse(checkout, "HEAD")
  if (head === remembered) {
    return undefined
  }
  const paths = await hostConfigurationCommitted(checkout, remembered, head)
  if (paths.length === 0) {
    return undefined
  }
  const branch = (await git(checkout, ["symbolic-ref", "-q", "--short", "HEAD"])).stdout.trim()
  const since = shortOid(remembered)
  return `The repair committed a change of host configuration on ${branch || "a detached HEAD"} (${since}..${shortOid(head)}): ${hostConfigurationRule(paths)}. Remove it with a new commit that restores each path to what ${since} held; nothing else of the repair is judged until it is gone.`
}

/** The sentence every refusal of a change to host configuration ends its cause with. */
function hostConfigurationRule(paths: readonly string[]): string {
  let named = paths.slice(0, MAX_NAMED_PATHS).join(", ")
  if (paths.length > MAX_NAMED_PATHS) {
    named += ` and ${paths.length - MAX_NAMED_PATHS} more`
  }
  return `${excerpt(named, MAX_NAMED_CHARACTERS)} is host configuration, which OpenCode or Claude Code loads settings, programs or code from, so no factory role changes it and the host takes in no change of it; a person makes that change`
}

export {
  checkoutChangesSince,
  hostConfigurationAmong,
  hostConfigurationCommitted,
  hostConfigurationRule,
  hostConfigurationSince,
  hostConfigurationUncommitted,
  MAX_NAMED_PATHS,
  repairCommittedHostConfiguration,
  singleMergeBase,
  taskScopeRefusal,
}
