/**
 * The hooks that Git configuration defines (`hook.<name>.command` with `hook.<name>.event`, Git 2.54 and
 * newer), and how the host switches them off: gitProcess.ts lists them before it starts a Git process, and
 * starts it with `hook.<name>.enabled=false` for each. `core.hooksPath` does not reach them, so a hook the
 * person's or a repository's configuration defines would otherwise run as the host, outside every sandbox,
 * on files a role wrote.
 */
import {
  GIT_CONFIG_COUNT_KEY,
  GIT_CONFIG_KEY_PREFIX,
  GIT_CONFIG_VALUE_PREFIX,
} from "./externalKeys.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"

/**
 * The Git arguments that print, NUL-terminated, the name of every configuration entry that defines a
 * hook, as Git reads configuration in the directory it runs in. A Git that knows no configured hooks
 * prints none of them, as it does where nothing is defined.
 */
const HOOK_LISTING = ["config", "--name-only", "-z", "--get-regexp", hookKeyPattern()] as const

/** The keys of a hook the listing looks for: what runs it and what it runs on, as an extended regular expression. */
function hookKeyPattern(): string {
  const variables = ["command", "event"]
  return `^hook[.].+[.](${variables.join("|")})$`
}

/** The exit status of `git config --get-regexp` when no entry matches. */
const NO_MATCH_EXIT = 1

/** The hook name of a configuration key that defines one: the part between `hook.` and the last `.command` or `.event`. */
const HOOK_KEY = /^hook\.(?<name>.+)\.(?:command|event)$/u

/**
 * The names, each once, of the hooks a {@link HOOK_LISTING} printed. A name keeps its case and may hold
 * dots, spaces, `=` and any non-ASCII letter.
 */
function hookNames(listing: string): string[] {
  const names = listing
    .split("\0")
    .map((key) => HOOK_KEY.exec(key)?.groups?.name)
    .filter((name): name is string => name !== undefined)
  return [...new Set(names)]
}

/** A `GIT_CONFIG_COUNT` Git accepts. */
const GIT_CONFIG_COUNT = /^\d+$/u

function withGitConfigEntries(
  environment: NodeJS.ProcessEnv,
  entries: ReadonlyArray<readonly [string, string]>,
): NodeJS.ProcessEnv {
  const held = environment[GIT_CONFIG_COUNT_KEY] ?? "0"
  if (entries.length === 0 || !GIT_CONFIG_COUNT.test(held)) {
    return environment
  }
  const first = Number(held)
  const updated: NodeJS.ProcessEnv = {
    ...environment,
    [GIT_CONFIG_COUNT_KEY]: String(first + entries.length),
  }
  entries.forEach(([key, value], index) => {
    updated[`${GIT_CONFIG_KEY_PREFIX}${first + index}`] = key
    updated[`${GIT_CONFIG_VALUE_PREFIX}${first + index}`] = value
  })
  return updated
}

/**
 * `environment` with `hook.<name>.enabled=false` for each of `names` added, as Git's numbered environment
 * settings (`GIT_CONFIG_COUNT`), which name any hook exactly where a `-c` word cannot name one that holds an
 * `=`. They are counted on from the entries the environment already holds. A count Git does not accept is
 * left alone, so Git refuses it itself.
 */
function withoutConfiguredHooks(
  environment: NodeJS.ProcessEnv,
  names: readonly string[],
): NodeJS.ProcessEnv {
  return withGitConfigEntries(
    environment,
    names.map((name) => [`hook.${name}.enabled`, "false"]),
  )
}

/** `environment` with `core.excludesFile` set via `GIT_CONFIG_COUNT` so host-planted placeholders stay untracked-ignored. */
function withExcludesEnvironment(
  environment: NodeJS.ProcessEnv,
  excludesFile: string,
): NodeJS.ProcessEnv {
  return withGitConfigEntries(environment, [["core.excludesFile", excludesFile]])
}

/** How long the hooks a directory configures are remembered. */
const HOOK_LISTING_TTL_MS = 2000

/** The directories whose hooks are remembered at once; the oldest is dropped for a newer one. */
const MAX_LISTED_DIRECTORIES = 256

/** The registry name of the remembered listings, which a test clears through {@link reloadSafeRegistry}. */
const HOOK_LISTINGS = "git-hook-listings"
/** Registry of in-flight unbounded hook listings keyed by `cwd` so concurrent starts share one probe. */
const HOOK_LISTINGS_IN_FLIGHT = "git-hook-listings-in-flight"

/** The hook names a directory configured, and when they were listed. */
interface HookListing {
  names: readonly string[]
  at: number
}

/** The listings, oldest first, shared by every plugin instance of the process. */
function hookListings(): Map<string, HookListing> {
  return reloadSafeRegistry(HOOK_LISTINGS, () => new Map<string, HookListing>())
}

/** Active shared configured-hook probe keyed by `cwd` with waiter ref-counting and cancellation. */
interface InFlightHookListing<T> {
  readonly promise: Promise<T>
  readonly controller: AbortController
  waiters: number
}

function inFlightHookListings<T>(): Map<string, InFlightHookListing<T>> {
  return reloadSafeRegistry(
    HOOK_LISTINGS_IN_FLIGHT,
    () => new Map<string, InFlightHookListing<T>>(),
  )
}

/**
 * The hook names listed for `cwd` less than {@link HOOK_LISTING_TTL_MS} before `now`, or undefined. A hook
 * configured in that time before a host command may run once.
 */
function recalledHookNames(cwd: string, now: number): readonly string[] | undefined {
  const listing = hookListings().get(cwd)
  if (listing === undefined || now - listing.at >= HOOK_LISTING_TTL_MS) {
    return undefined
  }
  return listing.names
}

/** Remembers `names` as the hooks `cwd` configures at `now`, dropping the oldest listing past {@link MAX_LISTED_DIRECTORIES}. */
function rememberHookNames(cwd: string, names: readonly string[], now: number): void {
  const listings = hookListings()
  listings.delete(cwd)
  listings.set(cwd, { names, at: now })
  for (const oldest of listings.keys()) {
    if (listings.size <= MAX_LISTED_DIRECTORIES) {
      return
    }
    listings.delete(oldest)
  }
}

export type { InFlightHookListing }
export {
  HOOK_LISTING,
  HOOK_LISTING_TTL_MS,
  HOOK_LISTINGS,
  HOOK_LISTINGS_IN_FLIGHT,
  hookNames,
  inFlightHookListings,
  MAX_LISTED_DIRECTORIES,
  NO_MATCH_EXIT,
  recalledHookNames,
  rememberHookNames,
  withExcludesEnvironment,
  withoutConfiguredHooks,
}
