/** The hooks Git configuration defines: the names a listing holds, how they are switched off, and how long a listing is remembered. */
import { afterEach, expect, test } from "bun:test"
import {
  HOOK_LISTING_TTL_MS,
  HOOK_LISTINGS,
  hookNames,
  MAX_LISTED_DIRECTORIES,
  recalledHookNames,
  rememberHookNames,
  withoutConfiguredHooks,
} from "../src/gitConfiguredHooks.ts"
import { reloadSafeRegistry } from "../src/hostRegistry.ts"

afterEach(() => reloadSafeRegistry(HOOK_LISTINGS, () => new Map()).clear())

/** A listing as Git prints it with `--name-only -z`: each key ends at a NUL. */
function listing(...keys: string[]): string {
  return keys.map((key) => `${key}\0`).join("")
}

test("a listing's hook names are what lies between hook. and the last .command or .event, each once", () => {
  expect(
    hookNames(
      listing(
        "hook.lint.event",
        "hook.lint.command",
        "hook.a.b.event",
        "hook.a b.command",
        "hook.a=b.command",
        "hook.Ünï.event",
        "hook.x.command.command",
      ),
    ),
  ).toEqual(["lint", "a.b", "a b", "a=b", "Ünï", "x.command"])
  expect(hookNames("")).toEqual([])
})

/** An environment of the given variables. */
function environmentOf(...variables: [string, string][]): NodeJS.ProcessEnv {
  return Object.fromEntries(variables)
}

test("each hook is given an enabled setting counted on from the numbered settings the environment holds", () => {
  const disabled = withoutConfiguredHooks(
    environmentOf(
      ["GIT_CONFIG_COUNT", "2"],
      ["GIT_CONFIG_KEY_0", "a.b"],
      ["GIT_CONFIG_VALUE_0", "1"],
      ["KEEP", "yes"],
    ),
    ["lint", "a=b"],
  )
  expect(disabled).toEqual(
    environmentOf(
      ["GIT_CONFIG_COUNT", "4"],
      ["GIT_CONFIG_KEY_0", "a.b"],
      ["GIT_CONFIG_VALUE_0", "1"],
      ["GIT_CONFIG_KEY_2", "hook.lint.enabled"],
      ["GIT_CONFIG_VALUE_2", "false"],
      ["GIT_CONFIG_KEY_3", "hook.a=b.enabled"],
      ["GIT_CONFIG_VALUE_3", "false"],
      ["KEEP", "yes"],
    ),
  )
})

test("an environment with no numbered settings starts at zero, and one with no hook is returned as it is", () => {
  expect(withoutConfiguredHooks({}, ["lint"])).toEqual(
    environmentOf(
      ["GIT_CONFIG_COUNT", "1"],
      ["GIT_CONFIG_KEY_0", "hook.lint.enabled"],
      ["GIT_CONFIG_VALUE_0", "false"],
    ),
  )
  const environment = environmentOf(["GIT_CONFIG_COUNT", "1"])
  expect(withoutConfiguredHooks(environment, [])).toBe(environment)
})

test("a count Git does not accept is left alone for Git to refuse", () => {
  const environment = environmentOf(["GIT_CONFIG_COUNT", "many"])
  expect(withoutConfiguredHooks(environment, ["lint"])).toBe(environment)
})

/** A time a test lists a directory at. */
const LISTED_AT = 1000

test("a listing is remembered for the bound and listed again once it has passed", () => {
  rememberHookNames("/repository", ["lint"], LISTED_AT)
  expect(recalledHookNames("/repository", LISTED_AT + HOOK_LISTING_TTL_MS - 1)).toEqual(["lint"])
  expect(recalledHookNames("/repository", LISTED_AT + HOOK_LISTING_TTL_MS)).toBeUndefined()
  expect(recalledHookNames("/elsewhere", LISTED_AT)).toBeUndefined()
})

test("past the bound on directories the oldest listing is dropped, and one listed again counts as new", () => {
  for (let index = 0; index < MAX_LISTED_DIRECTORIES; index += 1) {
    rememberHookNames(`/directory-${index}`, [], index)
  }
  rememberHookNames("/directory-0", ["again"], MAX_LISTED_DIRECTORIES)
  rememberHookNames("/newest", [], MAX_LISTED_DIRECTORIES)
  expect(recalledHookNames("/directory-1", MAX_LISTED_DIRECTORIES)).toBeUndefined()
  expect(recalledHookNames("/directory-0", MAX_LISTED_DIRECTORIES)).toEqual(["again"])
  expect(recalledHookNames("/directory-2", MAX_LISTED_DIRECTORIES)).toEqual([])
  expect(reloadSafeRegistry(HOOK_LISTINGS, () => new Map()).size).toBe(MAX_LISTED_DIRECTORIES)
})
