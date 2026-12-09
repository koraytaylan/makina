import { expect, test } from "bun:test"
import { mkdir, realpath, symlink } from "node:fs/promises"
import { join } from "node:path"
import {
  HOST_CONFIGURATION_NAMES,
  hostConfigurationName,
  hostConfigurationPattern,
  hostConfigurationRefusal,
  hostConfigurationTouch,
} from "../src/hostConfigurationPaths.ts"
import { namedPathTargets } from "../src/roleConfinement.ts"
import { scratchDirectories } from "./execution.ts"

const CHECKOUT = "/work/repository/.makina/factory/plan/wt/task"

const scratch = scratchDirectories("makina-host-configuration-")

/** The declared name the path `inside` the fixed checkout reaches. */
function named(inside: string): string | undefined {
  return hostConfigurationName(join(CHECKOUT, inside), CHECKOUT)
}

test("the list names every place a host loads settings, programs or code from, and no instruction document", () => {
  expect(HOST_CONFIGURATION_NAMES).toEqual([
    ".opencode",
    "opencode.json",
    "opencode.jsonc",
    ".claude",
    ".agents",
    ".mcp.json",
    ".worktreeinclude",
  ])
})

test.each(HOST_CONFIGURATION_NAMES)(
  "%s is host configuration at the checkout's root, in any directory below it, and with everything under it",
  (name) => {
    expect(named(name)).toBe(name)
    expect(named(join("packages", "app", name))).toBe(name)
    expect(named(join(name, "plugin", "start.ts"))).toBe(name)
    expect(named(join("packages", name, "skills", "x", "SKILL.md"))).toBe(name)
  },
)

test("a name is read as a volume that folds case reads it, in either Unicode form", () => {
  expect(named("OPENCODE.JSON")).toBe("opencode.json")
  expect(named(join(".OpenCode", "plugin", "start.ts"))).toBe(".opencode")
  expect(named(join(".Claude", "settings.json"))).toBe(".claude")
  expect(named(".MCP.json")).toBe(".mcp.json")
  // The long s folds to s, so a volume that folds case opens `.agents` for it.
  expect(named(join(".agentſ", "skills"))).toBe(".agents")
  expect(named("opencode.jſon")).toBe("opencode.json")
  // The dotless i folds to i the same way.
  expect(named(".worktreeınclude")).toBe(".worktreeinclude")
})

test("a longer name, an instruction document, the checkout itself and a path outside it are no host configuration", () => {
  const others = [
    "opencode.json.bak",
    "my.opencode",
    ".claudeignore",
    "opencode",
    join("docs", "claude", "settings.json"),
    "AGENTS.md",
    "CLAUDE.md",
    join("packages", "app", "AGENTS.md"),
    join("src", "mcp.json"),
  ]
  expect(others.map(named).filter((name) => name !== undefined)).toEqual([])
  expect(hostConfigurationName(CHECKOUT, CHECKOUT)).toBeUndefined()
  expect(hostConfigurationName("/work/repository/opencode.json", CHECKOUT)).toBeUndefined()
  // A checkout that itself lies under such a name is judged by the path inside it alone.
  const nested = "/home/person/.claude/worktrees/task"
  expect(hostConfigurationName(join(nested, "src", "a.ts"), nested)).toBeUndefined()
  expect(hostConfigurationName(join(nested, ".mcp.json"), nested)).toBe(".mcp.json")
})

test("the refusal says what the path is and that a person makes the change, when any place it may be opened is host configuration", () => {
  const inside = join(CHECKOUT, "src", "a.ts")
  const settings = join(CHECKOUT, ".claude", "settings.json")
  expect(hostConfigurationRefusal("src/a.ts", [inside], CHECKOUT)).toBeUndefined()
  expect(hostConfigurationRefusal("src/a.ts", [], CHECKOUT)).toBeUndefined()
  expect(hostConfigurationRefusal("notes/../x", [inside, settings], CHECKOUT)).toBe(
    `refused: notes/../x is host configuration (.claude) in your checkout ${CHECKOUT}: OpenCode or Claude Code loads settings, programs or code from it, so no factory role creates, changes, removes or renames it; a person makes that change`,
  )
})

test("a path is judged where the system would open it: through a link, a replaced parent, `..`, a trailing slash and another case", async () => {
  const checkout = await realpath(await scratch())
  await mkdir(join(checkout, "notes"))
  await mkdir(join(checkout, ".opencode", "plugin"), { recursive: true })
  // A link to a name, a dangling link to an absent one, and a parent that is a link into a named tree.
  await symlink(".opencode", join(checkout, "tools"))
  await symlink("opencode.json", join(checkout, "settings.json"))
  await symlink(join(".opencode", "plugin"), join(checkout, "sources"))
  const routes = [
    "opencode.json",
    "./opencode.json/",
    "notes/../opencode.jsonc",
    join(checkout, "notes", "..", ".mcp.json"),
    "tools/plugin/start.ts",
    "settings.json",
    "sources/start.ts",
    "sources/../opencode.json",
    // As text this is `notes/a.md`; the system steps from the link's target, into the named tree.
    "sources/../notes/a.md",
    ".OPENCODE/plugin/start.ts",
    "Notes/../.Claude/settings.local.json",
  ]
  const refusals = await Promise.all(
    routes.map(async (route) =>
      hostConfigurationRefusal(route, await namedPathTargets(route, checkout), checkout),
    ),
  )
  expect(routes.filter((_route, index) => refusals[index] === undefined)).toEqual([])
  const plain = ["notes/a.md", "notes/../CLAUDE.md", "AGENTS.md"]
  const allowed = await Promise.all(
    plain.map(async (route) =>
      hostConfigurationRefusal(route, await namedPathTargets(route, checkout), checkout),
    ),
  )
  expect(allowed.filter((refusal) => refusal !== undefined)).toEqual([])
})

test.each([
  [".claude/settings.json", ".claude"],
  [".opencode/plugin/x.ts", ".opencode"],
  ["opencode.json", "opencode.json"],
  ["OPENCODE.JSONC", "opencode.jsonc"],
  ["packages/web/.mcp.json", ".mcp.json"],
  ["docs/.agents/skills/a.md", ".agents"],
  [".worktreeinclude", ".worktreeinclude"],
  ["./.claude/x", ".claude"],
])("a touch '%s' names the host configuration %s", (touch, name) => {
  expect(hostConfigurationTouch(touch)).toBe(name)
})

test.each([
  "AGENTS.md",
  "CLAUDE.md",
  ".claude-plugin/plugin.json",
  "src/opencode.json.ts",
  "src/claude/settings.json",
  "*/settings.json",
])("a touch '%s' names no host configuration", (touch) => {
  expect(hostConfigurationTouch(touch)).toBeUndefined()
})

/** The Kelvin sign, which a volume that folds case folds to k. */
const KELVIN = "\u212A"

/** Whether the Seatbelt pattern of `root` matches `path`, read as the one POSIX regular expression it is. */
function patternMatches(root: string, path: string): boolean {
  return new RegExp(hostConfigurationPattern(root), "u").test(path)
}

test("a Seatbelt pattern matches every declared name at any depth below its root, and everything under it", () => {
  const root = "/work/checkout"
  for (const name of HOST_CONFIGURATION_NAMES) {
    expect(patternMatches(root, `${root}/${name}`)).toBe(true)
    expect(patternMatches(root, `${root}/a/b/${name}`)).toBe(true)
    expect(patternMatches(root, `${root}/${name}/x/y`)).toBe(true)
    expect(patternMatches(root, `${root}/a/${name}/x`)).toBe(true)
  }
})

test("a Seatbelt pattern matches a name in any case and in the forms that fold to it: the long s, the Kelvin sign and the dotless i", () => {
  const root = "/work/checkout"
  for (const path of [
    "OPENCODE.JSON",
    ".OpenCode/plugin/x.ts",
    "Opencode.Jsonc",
    ".CLAUDE/settings.json",
    ".Mcp.Json",
    ".agentſ",
    ".AGENTS",
    "opencode.jſon",
    ".worktreeinclude".replace("i", "ı"),
    ".worktreeinclude".replace("k", KELVIN),
    ".claude".replace("c", "C"),
  ]) {
    expect(patternMatches(root, `${root}/${path}`)).toBe(true)
  }
  expect(patternMatches(root, `${root}/.${KELVIN}`)).toBe(false)
})

test("a Seatbelt pattern matches no longer name, no instruction document and no plugin file, and nothing outside its root", () => {
  const root = "/work/checkout"
  for (const path of [
    "opencode.json.bak",
    "src/opencode.json.ts",
    "my.opencode",
    ".claudeignore",
    ".claude-plugin/plugin.json",
    "notes/claude/settings.json",
    "AGENTS.md",
    "CLAUDE.md",
    "src/a.ts",
    "opencode",
    "src/mcp.json",
  ]) {
    expect(patternMatches(root, `${root}/${path}`)).toBe(false)
  }
  // A sibling that shares the root's prefix is another tree, and neither the root nor a directory above it is a
  // name below it; a root that itself lies under a name is judged by the path inside it alone.
  expect(patternMatches(root, "/work/checkout2/.opencode")).toBe(false)
  expect(patternMatches(root, "/work/.opencode")).toBe(false)
  expect(patternMatches(root, root)).toBe(false)
  expect(patternMatches("/work/.claude/checkout", "/work/.claude/checkout/src/a.ts")).toBe(false)
  expect(patternMatches("/work/.claude/checkout", "/work/.claude/checkout/.mcp.json")).toBe(true)
})

test.each([..."\\.+()[]{}$^|*?"])(
  "the root's %s is matched as the character it is, never as syntax",
  (character) => {
    const root = `/work/a${character}b`
    expect(hostConfigurationPattern(root).startsWith(`^/work/a\\${character}b/`)).toBe(true)
    expect(patternMatches(root, `${root}/.opencode`)).toBe(true)
    // Another character in its place is another tree.
    expect(patternMatches(root, "/work/axb/.opencode")).toBe(false)
  },
)

test("a quote in the root, which no Seatbelt regular expression literal can hold, is matched as any one character", () => {
  const pattern = hostConfigurationPattern('/work/a"b')
  expect(pattern.startsWith("^/work/a.b/")).toBe(true)
  expect(pattern).not.toContain('"')
})

/** The highest code point of the Basic Multilingual Plane, which holds every character that folds to an ASCII letter. */
const LAST_BASIC_CODE_POINT = 0xff_ff

test("a Seatbelt pattern matches every spelling of a name that the judgement of a path reads as the name", () => {
  const checkout = "/work/checkout"
  const characters = Array.from({ length: LAST_BASIC_CODE_POINT }, (_unused, index) =>
    String.fromCodePoint(index + 1),
  )
  const spellings = characters.flatMap((character) => {
    const folds = character.normalize("NFC").toUpperCase().toLowerCase()
    return HOST_CONFIGURATION_NAMES.filter(
      (name) => folds !== character && folds.length === 1 && name.includes(folds),
    ).map((name) => ({ name, spelled: name.replace(folds, () => character) }))
  })
  const read = spellings.filter(
    ({ name, spelled }) => hostConfigurationName(join(checkout, spelled), checkout) === name,
  )
  expect(read.length).toBeGreaterThan(0)
  expect(read.filter(({ spelled }) => !patternMatches(checkout, `${checkout}/${spelled}`))).toEqual(
    [],
  )
})
