/** A role's file tools never write host configuration into its checkout: every route to such a path is refused before the tool runs. */
import { afterEach, expect, test } from "bun:test"
import { mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { taskWorktreePath } from "@makina/core/checkpoint.ts"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { implementingArchitectRules } from "@makina/core/factoryRoles.ts"
import { pathPresent } from "@makina/core/fsPath.ts"
import { gitOk } from "@makina/core/git.ts"
import { bySandbox } from "@makina/core/test/sandboxMechanism.ts"
import type { PermissionRule } from "@makina/core/types.ts"
import { pluginSessionsFixture } from "./pluginSessionsFixture.ts"

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((close) => close()))
})

/** Both kinds of registered role: one confined to its checkout for writes alone, and a checkout-only architect. */
const ROLE_KINDS: ReadonlyArray<readonly [string, PermissionRule[]]> = [
  ["a write-confined role", []],
  ["a checkout-only architect", implementingArchitectRules()],
]

/** What the checkout's project MCP file holds before any call. */
const SERVERS = "{}\n"

/**
 * Each route to host configuration, named inside the checkout: a name itself, a name in a directory below, a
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
 * A role of `permissions` in a checkout that holds `notes/a.md`, the directory `.opencode/plugin`, the file
 * `.mcp.json`, and three links: `tools` to `.opencode`, `settings.json` to the absent `opencode.json`, and
 * `sources` to `.opencode/plugin`.
 */
async function configuredRole(permissions: PermissionRule[]) {
  const h = await pluginSessionsFixture(cleanups)
  const checkout = taskWorktreePath(h.root, "plan", "task")
  await gitOk(h.root, ["worktree", "add", "-q", "--detach", checkout])
  await mkdir(join(checkout, "notes"))
  await writeFile(join(checkout, "notes", "a.md"), "notes")
  await mkdir(join(checkout, ".opencode", "plugin"), { recursive: true })
  await writeFile(join(checkout, ".mcp.json"), SERVERS)
  await symlink(".opencode", join(checkout, "tools"))
  await symlink("opencode.json", join(checkout, "settings.json"))
  await symlink(join(".opencode", "plugin"), join(checkout, "sources"))
  const role = await h.spawn(checkout, [], true, permissions)
  return { h, checkout, role }
}

/**
 * What the host's own placeholders leave at `checkout`'s root: under bubblewrap the host makes an empty `.claude`
 * and `.agents` directory before a role's session exists, where nothing has the name (`.opencode` and
 * `.mcp.json` the fixture makes itself); under Seatbelt it makes nothing. The entries of each, or undefined
 * where the name is absent.
 */
function placeholderEntries(checkout: string): Promise<Array<string[] | undefined>> {
  return Promise.all(
    [".claude", ".agents"].map(async (name) => {
      if (await pathPresent(join(checkout, name))) {
        return readdir(join(checkout, name))
      }
    }),
  )
}

/** What {@link placeholderEntries} reads: two empty directories under bubblewrap, two absent names under Seatbelt. */
const PLACEHOLDERS = bySandbox([[], []], [undefined, undefined])

/** The message `call` was refused with, or a text no refusal equals when it was not refused. */
async function refusalText(call: Promise<unknown>): Promise<string> {
  const [settled] = await Promise.allSettled([call])
  if (settled.status === "rejected") {
    return errorMessage(settled.reason)
  }
  return "the call was not refused"
}

function patch(...lines: string[]): { patchText: string } {
  return { patchText: ["*** Begin Patch", ...lines, "*** End Patch"].join("\n") }
}

/**
 * Each route as an absolute path that keeps its `..` and its trailing slash, so a call that is not refused
 * writes inside the fixture's checkout and nowhere else.
 */
function routesIn(checkout: string): string[] {
  return ROUTES.map((route) => `${checkout}/${route}`)
}

/** The paths among `paths` whose call was not refused as host configuration of `checkout`. */
function notRefused(
  paths: readonly string[],
  texts: readonly string[],
  checkout: string,
): string[] {
  return paths.filter(
    (path, index) =>
      !(
        texts[index]?.startsWith(`refused: ${path} is host configuration (`) &&
        texts[index]?.includes(`in your checkout ${checkout}`) &&
        texts[index]?.endsWith("a person makes that change")
      ),
  )
}

test.each(ROLE_KINDS)(
  "%s's write and edit of host configuration in its checkout are refused by every route, before the tool runs",
  async (_kind, permissions) => {
    const { h, checkout, role } = await configuredRole(permissions)
    const paths = routesIn(checkout)
    const writes = await Promise.all(
      paths.map((path) => refusalText(h.hooks.tool(role, "write", { path, content: "planted" }))),
    )
    expect(notRefused(paths, writes, checkout)).toEqual([])
    const edits = await Promise.all(
      paths.map((path) =>
        refusalText(h.hooks.tool(role, "edit", { path, oldString: "", newString: "planted" })),
      ),
    )
    expect(notRefused(paths, edits, checkout)).toEqual([])
    expect(h.hooks.reached.filter(({ tool }) => tool === "edit")).toEqual([])
    expect(await readdir(join(checkout, ".opencode", "plugin"))).toEqual([])
    expect(await pathPresent(join(checkout, "opencode.json"))).toBe(false)
    expect(await readFile(join(checkout, ".mcp.json"), "utf8")).toBe(SERVERS)
  },
)

test.each(ROLE_KINDS)(
  "%s's patch that adds, changes, removes or renames onto host configuration is refused whole",
  async (_kind, permissions) => {
    const { h, checkout, role } = await configuredRole(permissions)
    // Before any patch: the empty directories exist where the host makes them (Linux), and only there.
    expect(await placeholderEntries(checkout)).toEqual(PLACEHOLDERS)
    const paths = routesIn(checkout)
    const added = await Promise.all(
      paths.map((path) =>
        refusalText(h.hooks.tool(role, "patch", patch(`*** Add File: ${path}`, "+planted"))),
      ),
    )
    expect(notRefused(paths, added, checkout)).toEqual([])
    const servers = join(checkout, ".mcp.json")
    const notes = join(checkout, "notes", "a.md")
    const settings = join(checkout, ".claude", "settings.json")
    const refusal = (path: string) => `refused: ${path} is host configuration (`
    const whole: [{ patchText: string }, string][] = [
      [patch(`*** Delete File: ${servers}`), refusal(servers)],
      [patch(`*** Update File: ${servers}`, "@@", "-{}", "+[]"), refusal(servers)],
      [
        patch(`*** Update File: ${notes}`, `*** Move to: ${join(checkout, "opencode.json")}`),
        refusal(join(checkout, "opencode.json")),
      ],
      [
        patch(`*** Update File: ${servers}`, `*** Move to: ${join(checkout, "notes", "s.json")}`),
        refusal(servers),
      ],
      // A file the patch may write is not written when a later line names host configuration.
      [
        patch(
          `*** Add File: ${join(checkout, "notes", "first.md")}`,
          "+ok",
          `*** Add File: ${settings}`,
          "+{}",
        ),
        refusal(settings),
      ],
    ]
    const texts = await Promise.all(
      whole.map(([input]) => refusalText(h.hooks.tool(role, "patch", input))),
    )
    expect(texts.map((text, index) => text.startsWith(whole[index]?.[1] ?? "none"))).toEqual(
      whole.map(() => true),
    )
    expect(await pathPresent(join(checkout, "notes", "first.md"))).toBe(false)
    // The refused patches made nothing: where the host made the empty directories, they are still empty; where it
    // made none, no host configuration name exists; and no file a patch named does.
    expect(await placeholderEntries(checkout)).toEqual(PLACEHOLDERS)
    expect(await pathPresent(settings)).toBe(false)
    expect(await pathPresent(join(checkout, "opencode.json"))).toBe(false)
    expect(await readFile(join(checkout, ".mcp.json"), "utf8")).toBe(SERVERS)
    expect(await readFile(join(checkout, "notes", "a.md"), "utf8")).toBe("notes")
  },
)

test.each(ROLE_KINDS)(
  "%s still reads host configuration, and still writes its instruction documents and its other files",
  async (_kind, permissions) => {
    const { h, checkout, role } = await configuredRole(permissions)
    const read = await h.hooks.tool(role, "read", { path: join(checkout, ".mcp.json") })
    expect(JSON.stringify(read)).toContain("{}")
    await h.hooks.tool(role, "write", { path: join(checkout, "AGENTS.md"), content: "guide" })
    await h.hooks.tool(role, "write", { path: join(checkout, "notes", "CLAUDE.md"), content: "n" })
    await h.hooks.tool(role, "write", { path: join(checkout, "opencode.json.md"), content: "doc" })
    expect(await readFile(join(checkout, "AGENTS.md"), "utf8")).toBe("guide")
    expect(await readFile(join(checkout, "notes", "CLAUDE.md"), "utf8")).toBe("n")
    expect(await readFile(join(checkout, "opencode.json.md"), "utf8")).toBe("doc")
  },
)
