import { afterEach, expect, test } from "bun:test"
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join, relative } from "node:path"
import { taskWorktreePath } from "@makina/core/checkpoint.ts"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { implementingArchitectRules } from "@makina/core/factoryRoles.ts"
import { pathPresent } from "@makina/core/fsPath.ts"
import { gitOk } from "@makina/core/git.ts"
import type { PermissionRule } from "@makina/core/types.ts"
import { ACTIONS_PAST_THE_ROLE_SESSION } from "@makina/core/verification.ts"
import { pluginSessionsFixture } from "./pluginSessionsFixture.ts"

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((close) => close()))
})

/** The host tools that reach past a role's session: every action no role's rules allow, and the worktree removal. */
const TOOLS_PAST_THE_SESSION = [...ACTIONS_PAST_THE_ROLE_SESSION, "opencode_worktree_remove"]

/** The host's image tool, which writes beside the path it is given and reads the files its `images` name. */
const IMAGE_TOOL = "experimental_image_generate"

/** The repository's main working tree as a role must leave it: `kept` unchanged, and neither `stray` nor `planted`. */
const MAIN_TREE_UNTOUCHED = { kept: "kept", stray: false, planted: false }

/**
 * A role in a checkout linked under the fixture repository, which holds `escape`, a link to the
 * repository's main working tree, where the file `kept` lies and `stray` does not exist, and `tree`,
 * a link to the main working tree's `src`, whose parent is where `planted` would lie.
 */
async function linkedRole(permissions: PermissionRule[]) {
  const h = await pluginSessionsFixture(cleanups)
  const checkout = taskWorktreePath(h.root, "plan", "task")
  await gitOk(h.root, ["worktree", "add", "-q", "--detach", checkout])
  await symlink(h.root, join(checkout, "escape"))
  await mkdir(join(h.root, "src"))
  await symlink(join(h.root, "src"), join(checkout, "tree"))
  await writeFile(join(h.root, "kept"), "kept")
  await writeFile(join(checkout, "inside"), "inside")
  const role = await h.spawn(checkout, [], true, permissions)
  return {
    h,
    checkout,
    role,
    stray: join(checkout, "escape", "stray"),
    kept: join(checkout, "escape", "kept"),
    /** What the main working tree holds of its files: the text of `kept`, and whether `stray` and `planted` exist. */
    mainTree: async () => ({
      kept: await readFile(join(h.root, "kept"), "utf8"),
      stray: await pathPresent(join(h.root, "stray")),
      planted: await pathPresent(join(h.root, "planted")),
    }),
  }
}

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

/** Both kinds of registered role: one confined to its checkout for writes alone, and a checkout-only architect. */
const ROLE_KINDS: ReadonlyArray<readonly [string, PermissionRule[]]> = [
  ["a write-confined role", []],
  ["a checkout-only architect", implementingArchitectRules()],
]

test.each(ROLE_KINDS)(
  "%s's patch through a link out of its checkout is refused as its write is, whichever line names the path",
  async (_kind, permissions) => {
    const { h, checkout, role, stray, kept, mainTree } = await linkedRole(permissions)
    const strayRefusal = await refusalText(h.hooks.write(role, stray, "stray"))
    const keptRefusal = await refusalText(h.hooks.write(role, kept, "changed"))
    expect(strayRefusal).toStartWith(`refused: ${stray} is outside your checkout ${checkout};`)
    expect(keptRefusal).toStartWith(`refused: ${kept} is outside your checkout ${checkout};`)
    const inside = join(checkout, "inside")
    const refused: [{ patchText: string }, string][] = [
      [patch(`*** Add File: ${stray}`, "+stray"), strayRefusal],
      [patch(`*** Delete File: ${kept}`), keptRefusal],
      [patch(`*** Update File: ${kept}`, "@@", "-kept", "+changed"), keptRefusal],
      [patch(`*** Update File: ${inside}`, `*** Move to: ${stray}`), strayRefusal],
      [patch(`*** Update File: ${kept}`, `*** Move to: ${join(checkout, "taken")}`), keptRefusal],
      // A later file of the patch, an indented header, a line ending in a carriage return and a heredoc wrapper.
      [
        patch(`*** Add File: ${join(checkout, "first")}`, "+ok", `*** Add File: ${stray}`),
        strayRefusal,
      ],
      [patch(`  *** Add File: ${stray}\r`, "+stray\r"), strayRefusal],
      [
        { patchText: `cat <<'EOF'\n${patch(`*** Add File: ${stray}`, "+stray").patchText}\nEOF` },
        strayRefusal,
      ],
    ]
    const texts = await Promise.all(
      refused.map(([input]) => refusalText(h.hooks.tool(role, "patch", input))),
    )
    expect(texts).toEqual(refused.map(([, refusal]) => refusal))
    expect(await mainTree()).toEqual(MAIN_TREE_UNTOUCHED)
    expect(await pathPresent(join(checkout, "first"))).toBe(false)
    expect(await readFile(inside, "utf8")).toBe("inside")
  },
)

test("a role's patch inside its checkout reaches the host's tool, and a patch it cannot read for paths is refused whole", async () => {
  const { h, checkout, role, mainTree } = await linkedRole(implementingArchitectRules())
  const added = join(checkout, "added")
  await h.hooks.tool(
    role,
    "patch",
    patch(`*** Add File: ${added}`, "+ok", "*** Update File: inside", "@@", " *** Settings ***"),
  )
  expect(await readFile(added, "utf8")).toBe("ok\n")
  const unreadable: unknown[] = [
    "*** Add File: text, not a record",
    {},
    { patchText: 7 },
    patch("*** Rename File: inside -> escape/stray"),
  ]
  const texts = await Promise.all(
    unreadable.map((input) => refusalText(h.hooks.tool(role, "patch", input))),
  )
  expect(texts).toEqual([
    "refused: a patch without its text names no path to judge, so nothing of it is applied",
    "refused: a patch without its text names no path to judge, so nothing of it is applied",
    "refused: a patch without its text names no path to judge, so nothing of it is applied",
    'refused: the patch line "*** Rename File: inside -> escape/stray" is no marker this host knows, so the paths it may name cannot be judged and nothing of the patch is applied',
  ])
  expect(await mainTree()).toEqual(MAIN_TREE_UNTOUCHED)
})

test("a session that is no registered role patches where the host lets it", async () => {
  const { h, stray } = await linkedRole([])
  await h.hooks.tool("main-chat", "patch", patch(`*** Add File: ${stray}`, "+mine"))
  expect(await readFile(join(h.root, "stray"), "utf8")).toBe("mine\n")
})

test.each(ROLE_KINDS)(
  "%s is refused a generated image before the tool runs, whichever files the call names",
  async (_kind, permissions) => {
    const { h, checkout, role, kept } = await linkedRole(permissions)
    // The host saves an image under the path's name with the image's own extension, here through a link out.
    await symlink(join(h.root, "kept"), join(checkout, "shot.png"))
    const calls = [
      { prompt: "a diagram", path: "shot" },
      { prompt: "a diagram", path: join(checkout, "diagram.png") },
      { prompt: "a diagram", path: "inside.png", images: [kept] },
    ]
    const texts = await Promise.all(
      calls.map((input) => refusalText(h.hooks.tool(role, IMAGE_TOOL, input))),
    )
    expect(texts).toEqual(
      calls.map(
        () =>
          `refused: a factory role never calls ${IMAGE_TOOL}: it works in its own session and checkout alone, where its sandbox, its environment and its write confinement hold`,
      ),
    )
    expect(h.hooks.reached).toEqual([])
    // The person's own chat is no role, so its call reaches the host's tool.
    await h.hooks.tool("main-chat", IMAGE_TOOL, calls[0])
    expect(h.hooks.reached).toEqual([{ tool: IMAGE_TOOL, input: calls[0] }])
  },
)

test.each(ROLE_KINDS)(
  "%s is refused every host tool that reaches past its session, before the tool runs",
  async (_kind, permissions) => {
    const { h, role } = await linkedRole(permissions)
    const texts = await Promise.all(
      TOOLS_PAST_THE_SESSION.map((id) => refusalText(h.hooks.tool(role, id, {}))),
    )
    expect(texts).toEqual(
      TOOLS_PAST_THE_SESSION.map(
        (id) =>
          `refused: a factory role never calls ${id}: it works in its own session and checkout alone, where its sandbox, its environment and its write confinement hold`,
      ),
    )
    expect(h.hooks.reached).toEqual([])
    // The person's own chat is no role, so its calls reach the host's tools.
    await Promise.all(TOOLS_PAST_THE_SESSION.map((id) => h.hooks.tool("main-chat", id, {})))
    expect(h.hooks.reached.map((call) => call.tool)).toEqual(TOOLS_PAST_THE_SESSION)
  },
)

test("a role's file tools take a home-relative path where the host resolves it, never inside the checkout", async () => {
  const { h, checkout, role, mainTree } = await linkedRole(implementingArchitectRules())
  // The host expands a leading `~`, so these name files of the repository's main working tree.
  const main = join("~", relative(homedir(), h.root))
  const outside = `refused: ${join(h.root, "stray")} is outside your checkout ${checkout};`
  expect(await refusalText(h.hooks.write(role, join(main, "stray"), "stray"))).toStartWith(outside)
  expect(
    await refusalText(
      h.hooks.tool(role, "patch", patch(`*** Add File: ${join(main, "stray")}`, "+stray")),
    ),
  ).toStartWith(outside)
  expect(await refusalText(h.hooks.read(role, join(main, "kept")))).toContain(
    "is outside your checkout",
  )
  expect(await mainTree()).toEqual(MAIN_TREE_UNTOUCHED)
})

test.each(ROLE_KINDS)(
  "%s's write, edit and patch named through a link and back out of it with `..` are refused where the kernel would open them",
  async (_kind, permissions) => {
    const { h, checkout, role, mainTree } = await linkedRole(permissions)
    // Each path reads as one inside the checkout when its `..` is taken as text before the link is read.
    const named = [`${checkout}/tree/../planted`, "tree/../planted"]
    const refusals = named.map((path) => `refused: ${path} is outside your checkout ${checkout};`)
    const calls = [
      (path: string) => h.hooks.write(role, path, "planted"),
      (path: string) => h.hooks.tool(role, "edit", { path, oldString: "", newString: "planted" }),
      (path: string) => h.hooks.tool(role, "patch", patch(`*** Add File: ${path}`, "+planted")),
    ]
    const texts = await Promise.all(
      calls.map((call) => Promise.all(named.map((path) => refusalText(call(path))))),
    )
    for (const refused of texts) {
      // Each refusal starts by naming the path as the role named it.
      expect(refused.map((text, index) => text.slice(0, refusals[index]?.length))).toEqual(refusals)
    }
    expect(h.hooks.reached).toEqual([])
    expect(await mainTree()).toEqual(MAIN_TREE_UNTOUCHED)
  },
)

test.each(ROLE_KINDS)(
  "%s's write, edit and patch of its linked checkout's `.git` entry, which decides the Git configuration read there, are refused by its name and through a link",
  async (_kind, permissions) => {
    const { h, checkout, role } = await linkedRole(permissions)
    const entry = join(checkout, ".git")
    const before = await readFile(entry, "utf8")
    await symlink(".git", join(checkout, "entry"))
    const named = [entry, join(checkout, "entry"), `${checkout}/notes/../.git`]
    const calls = [
      (path: string) => h.hooks.write(role, path, "gitdir: /elsewhere"),
      (path: string) => h.hooks.tool(role, "edit", { path, oldString: "", newString: "x" }),
      (path: string) => h.hooks.tool(role, "patch", patch(`*** Delete File: ${path}`)),
      (path: string) =>
        h.hooks.tool(role, "patch", patch("*** Update File: inside", `*** Move to: ${path}`)),
    ]
    const texts = await Promise.all(
      calls.flatMap((call) => named.map((path) => refusalText(call(path)))),
    )
    expect(texts).toEqual(
      calls.flatMap(() =>
        named.map(
          (path) =>
            `refused: ${path} decides which Git configuration is read in your checkout ${checkout}, which edit and write tools never change`,
        ),
      ),
    )
    expect(h.hooks.reached).toEqual([])
    expect(await readFile(entry, "utf8")).toBe(before)
  },
)

test("a checkout-only role's glob whose pattern steps through a link and back out of it with `..` is refused", async () => {
  const { h, checkout, role } = await linkedRole(implementingArchitectRules())
  expect(await refusalText(h.hooks.tool(role, "glob", { pattern: "tree/../**/*.ts" }))).toStartWith(
    `refused: ${checkout}/tree/../ is outside your checkout ${checkout};`,
  )
  expect(h.hooks.reached).toEqual([])
  const inside = { pattern: "lib/../**/*.ts" }
  await h.hooks.tool(role, "glob", inside)
  expect(h.hooks.reached).toEqual([{ tool: "glob", input: inside }])
})

test("a checkout-only role's glob refuses escaping brace alternatives, post-wildcard '..', and '~/' paths", async () => {
  const { h, role } = await linkedRole(implementingArchitectRules())
  const patterns = [
    "{/usr,src}/*.ts",
    "{../x,src}/*.ts",
    "src/*/../../secret",
    "*/../*.ts",
    "~/*.ts",
    "{~/*.ts,src/*.ts}",
    "{src,lib/*.ts",
  ]
  const refusals = await Promise.all(
    patterns.map((pattern) => refusalText(h.hooks.tool(role, "glob", { pattern }))),
  )
  for (const refusal of refusals) {
    expect(refusal).toStartWith("refused:")
  }
  expect(h.hooks.reached).toEqual([])
  const allowedBraces = { pattern: "{src,lib}/*.ts" }
  await h.hooks.tool(role, "glob", allowedBraces)
  expect(h.hooks.reached).toEqual([{ tool: "glob", input: allowedBraces }])
})
