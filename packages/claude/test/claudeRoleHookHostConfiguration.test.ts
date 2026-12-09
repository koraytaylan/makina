/** A role's file tools never write host configuration into its checkout: every route to such a path is refused by the hook. */
import { afterEach, expect, test } from "bun:test"
import { mkdir, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { implementingArchitectRules } from "@makina/core/factoryRoles.ts"
import type { PermissionRule } from "@makina/core/types.ts"
import {
  ask,
  FILE_PATH,
  type Fixture,
  fixture,
  NEW_STRING,
  OLD_STRING,
  removeRoleHookFixtures,
} from "./claudeRoleHarness.ts"
import { ALLOW_ALL } from "./claudeRoleShellScreenFixture.ts"

afterEach(removeRoleHookFixtures)

/** Both kinds of role that write: one confined to its checkout for writes alone, and a checkout-only architect. */
const ROLE_KINDS: ReadonlyArray<readonly [string, PermissionRule[]]> = [
  ["a write-confined role", ALLOW_ALL],
  ["a checkout-only architect", implementingArchitectRules()],
]

/** The field NotebookEdit names its file in. */
const NOTEBOOK_PATH = "notebook_path"

/**
 * Each route to host configuration, named against the checkout: a name itself, a name in a directory below, a
 * path under a named directory, a link to a name, a dangling link to an absent name, a parent that is a link into
 * a named tree, a `..` that steps from that link's target, a trailing slash and another case.
 */
const ROUTES = [
  "opencode.json",
  "packages/app/opencode.jsonc",
  ".opencode/plugin/start.ts",
  ".claude/settings.local.json",
  ".agents/skills/x/SKILL.md",
  ".mcp.json",
  "tools/plugin/start.ts",
  "settings.json",
  "sources/start.ts",
  "sources/../notes/a.md",
  "notes/../opencode.json/",
  ".OpenCode/plugin/start.ts",
  "OPENCODE.JSON",
]

/**
 * A role of `rules` whose checkout holds `notes/a.md`, the directory `.opencode/plugin`, the file `.mcp.json`,
 * and three links: `tools` to `.opencode`, `settings.json` to the absent `opencode.json`, and `sources` to
 * `.opencode/plugin`.
 */
async function configuredRole(rules: PermissionRule[]): Promise<Fixture> {
  const f = await fixture(rules)
  await mkdir(join(f.checkout, "notes"))
  await writeFile(join(f.checkout, "notes", "a.md"), "notes")
  await mkdir(join(f.checkout, ".opencode", "plugin"), { recursive: true })
  await writeFile(join(f.checkout, ".mcp.json"), "{}\n")
  await symlink(".opencode", join(f.checkout, "tools"))
  await symlink("opencode.json", join(f.checkout, "settings.json"))
  await symlink(join(".opencode", "plugin"), join(f.checkout, "sources"))
  return f
}

/** The routes among `ROUTES` whose verdict is not the refusal of host configuration in the fixture's checkout. */
function notRefused(f: Fixture, reasons: readonly unknown[]): string[] {
  return ROUTES.filter((route, index) => {
    const reason = String(reasons[index])
    return !(
      reason.startsWith(`refused: ${route} is host configuration (`) &&
      reason.includes(`in your checkout ${f.confinement.checkout}`) &&
      reason.endsWith("a person makes that change")
    )
  })
}

test.each(ROLE_KINDS)(
  "%s's Write, Edit and NotebookEdit of host configuration in its checkout are refused by every route",
  async (_kind, rules) => {
    const f = await configuredRole(rules)
    const calls: [string, (path: string) => Record<string, unknown>][] = [
      ["Write", (path) => ({ [FILE_PATH]: path, content: "planted" })],
      ["Edit", (path) => ({ [FILE_PATH]: path, [OLD_STRING]: "", [NEW_STRING]: "planted" })],
      ["NotebookEdit", (path) => ({ [NOTEBOOK_PATH]: path })],
    ]
    const missed = await Promise.all(
      calls.map(async ([tool, input]) => {
        const verdicts = await Promise.all(ROUTES.map((route) => ask(f, tool, input(route))))
        return [
          tool,
          notRefused(
            f,
            verdicts.map(({ reason }) => reason),
          ),
          verdicts.filter(({ decision }) => decision !== "deny").length,
        ]
      }),
    )
    expect(missed).toEqual([
      ["Write", [], 0],
      ["Edit", [], 0],
      ["NotebookEdit", [], 0],
    ])
  },
)

test.each(ROLE_KINDS)(
  "%s still reads host configuration, and still writes its instruction documents and its other files",
  async (_kind, rules) => {
    const f = await configuredRole(rules)
    const reads = await Promise.all([
      ask(f, "Read", { [FILE_PATH]: ".mcp.json" }),
      ask(f, "Grep", { pattern: "x", path: ".opencode" }),
      ask(f, "Glob", { pattern: ".opencode/**" }),
    ])
    expect(reads.map(({ decision }) => decision)).toEqual(["allow", "allow", "allow"])
    const writes = await Promise.all(
      ["AGENTS.md", "notes/CLAUDE.md", "opencode.json.md", "notes/a.md"].map((path) =>
        ask(f, "Write", { [FILE_PATH]: path, content: "text" }),
      ),
    )
    expect(writes.map(({ decision }) => decision)).toEqual(["allow", "allow", "allow", "allow"])
  },
)
