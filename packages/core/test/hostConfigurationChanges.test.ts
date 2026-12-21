import { expect, test } from "bun:test"
import { chmod, mkdir, symlink, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { git, gitOk } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import {
  checkoutChangesSince,
  hostConfigurationAmong,
  hostConfigurationCommitted,
  hostConfigurationRule,
  hostConfigurationSince,
  hostConfigurationUncommitted,
  taskScopeRefusal,
} from "../src/hostConfigurationChanges.ts"
import { EXECUTABLE_MODE, initTestRepository, scratchDirectories } from "./execution.ts"

/** How many paths a refusal names before it counts the rest. */
const NAMED_PATHS = 8

/** How many paths a refusal leaves to its count. */
const UNNAMED_PATHS = 3

const scratch = scratchDirectories("makina-host-configuration-changes-")

/** The files a repository starts with: some look like host configuration and are not. */
const BASE_FILES: ReadonlyArray<readonly [string, string]> = [
  ["README.md", "readme\n"],
  ["AGENTS.md", "agents\n"],
  [".claude-plugin/plugin.json", "{}\n"],
  ["src/opencode.json.ts", "o\n"],
  ["notes/claude/settings.json", "{}\n"],
  [".claude/old.json", "{}\n"],
]

/** Write `text` to `path` below `root`, making its directories. */
async function put(root: string, path: string, text: string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true })
  await writeFile(join(root, path), text)
}

/** A repository whose first commit holds {@link BASE_FILES}. */
async function repository(): Promise<{ root: string; base: string }> {
  const root = await scratch()
  await initTestRepository(root)
  await Promise.all(BASE_FILES.map(([path, text]) => put(root, path, text)))
  await gitOk(root, ["add", "-f", "-A"])
  await gitOk(root, ["commit", "-q", "-m", "test: base"])
  return { root, base: await revParse(root, "HEAD") }
}

/** Commit everything in the working tree of `root`, ignoring nothing, and return the new head. */
async function commitEverything(root: string): Promise<string> {
  await gitOk(root, ["add", "-f", "-A"])
  await gitOk(root, ["commit", "-q", "-m", "test: change"])
  return revParse(root, "HEAD")
}

test("hostConfigurationAmong names each host configuration path once, sorted, at any depth and with case folded", async () => {
  const { root } = await repository()
  expect(
    hostConfigurationAmong(root, [
      "packages/a/.mcp.json",
      ".OpenCode/x",
      "README.md",
      ".claude/settings.json",
      ".claude/settings.json",
      ".agents",
    ]),
  ).toEqual([".OpenCode/x", ".agents", ".claude/settings.json", "packages/a/.mcp.json"])
})

test("hostConfigurationAmong counts no instruction document, plugin file or look-alike name", async () => {
  const { root } = await repository()
  expect(
    hostConfigurationAmong(root, [
      ".claude-plugin/plugin.json",
      "src/opencode.json.ts",
      "notes/claude/settings.json",
      "AGENTS.md",
      "CLAUDE.md",
    ]),
  ).toEqual([])
})

test("hostConfigurationCommitted names a path a commit adds, changes and removes", async () => {
  const { root, base } = await repository()
  await put(root, ".claude/settings.json", "{}\n")
  await put(root, ".claude/old.json", '{"changed":true}\n')
  await put(root, "docs/ordinary.md", "ordinary\n")
  const added = await commitEverything(root)
  expect(await hostConfigurationCommitted(root, base, added)).toEqual([
    ".claude/old.json",
    ".claude/settings.json",
  ])
  await gitOk(root, ["rm", "-q", "-r", ".claude"])
  const removed = await commitEverything(root)
  expect(await hostConfigurationCommitted(root, added, removed)).toEqual([
    ".claude/old.json",
    ".claude/settings.json",
  ])
})

test("hostConfigurationCommitted names a deep .mcp.json and a folded .OpenCode directory", async () => {
  const { root, base } = await repository()
  await put(root, "packages/a/.mcp.json", "{}\n")
  await put(root, "src/.OpenCode/plugin/x.ts", "export {}\n")
  await put(root, "docs/ordinary.md", "ordinary\n")
  const head = await commitEverything(root)
  expect(await hostConfigurationCommitted(root, base, head)).toEqual([
    "packages/a/.mcp.json",
    "src/.OpenCode/plugin/x.ts",
  ])
})

test("hostConfigurationCommitted counts a rename out of a host directory as a removal there, whatever diff.renames says", async () => {
  const { root, base } = await repository()
  await gitOk(root, ["config", "diff.renames", "copies"])
  await gitOk(root, ["mv", ".claude/old.json", "docs-old.json"])
  const head = await commitEverything(root)
  expect(await hostConfigurationCommitted(root, base, head)).toEqual([".claude/old.json"])
})

test("hostConfigurationCommitted counts a rename into a host directory by its new path", async () => {
  const { root, base } = await repository()
  await gitOk(root, ["config", "diff.renames", "true"])
  await gitOk(root, ["mv", "README.md", ".mcp.json"])
  const head = await commitEverything(root)
  expect(await hostConfigurationCommitted(root, base, head)).toEqual([".mcp.json"])
})

test("hostConfigurationCommitted counts a symbolic link named .agents", async () => {
  const { root, base } = await repository()
  await symlink("README.md", join(root, ".agents"))
  const head = await commitEverything(root)
  expect(await hostConfigurationCommitted(root, base, head)).toEqual([".agents"])
})

test("hostConfigurationCommitted counts a file whose mode alone changed", async () => {
  const { root, base } = await repository()
  await chmod(join(root, ".claude/old.json"), EXECUTABLE_MODE)
  const head = await commitEverything(root)
  expect(await hostConfigurationCommitted(root, base, head)).toEqual([".claude/old.json"])
})

test("hostConfigurationCommitted counts a submodule entry in a host directory", async () => {
  const { root, base } = await repository()
  const other = await repository()
  await gitOk(root, ["update-index", "--add", "--cacheinfo", `160000,${other.base},.claude/vendor`])
  await gitOk(root, ["commit", "-q", "-m", "test: gitlink"])
  expect(await hostConfigurationCommitted(root, base, "HEAD")).toEqual([".claude/vendor"])
})

test("hostConfigurationCommitted counts no change of the files that only look like host configuration", async () => {
  const { root, base } = await repository()
  await put(root, ".claude-plugin/plugin.json", '{"changed":true}\n')
  await put(root, "src/opencode.json.ts", "changed\n")
  await put(root, "notes/claude/settings.json", '{"changed":true}\n')
  await put(root, "AGENTS.md", "changed\n")
  const head = await commitEverything(root)
  expect(await hostConfigurationCommitted(root, base, head)).toEqual([])
})

test("hostConfigurationUncommitted names a staged, unstaged and untracked host path and no ordinary one", async () => {
  const { root } = await repository()
  await put(root, ".claude/old.json", '{"changed":true}\n')
  await put(root, "tools/.mcp.json", "{}\n")
  await put(root, "opencode.json", "{}\n")
  await put(root, "docs/ordinary.md", "ordinary\n")
  await gitOk(root, ["add", "opencode.json"])
  expect(await hostConfigurationUncommitted(root)).toEqual([
    ".claude/old.json",
    "opencode.json",
    "tools/.mcp.json",
  ])
})

test("hostConfigurationUncommitted names nothing in a clean checkout", async () => {
  const { root } = await repository()
  expect(await hostConfigurationUncommitted(root)).toEqual([])
})

test("hostConfigurationSince names what the head brings and not what the base gained meanwhile", async () => {
  const { root } = await repository()
  await gitOk(root, ["checkout", "-q", "-b", "plan"])
  await put(root, "docs/plan.md", "plan\n")
  await put(root, ".claude/settings.json", "{}\n")
  const head = await commitEverything(root)
  await gitOk(root, ["checkout", "-q", "main"])
  await put(root, "opencode.json", "{}\n")
  const tip = await commitEverything(root)
  expect(await hostConfigurationSince(root, tip, head)).toEqual([".claude/settings.json"])
})

test("hostConfigurationSince names nothing when only the base gained host configuration, merged into the head or not", async () => {
  const { root } = await repository()
  await gitOk(root, ["checkout", "-q", "-b", "plan"])
  await put(root, "docs/plan.md", "plan\n")
  const head = await commitEverything(root)
  await gitOk(root, ["checkout", "-q", "main"])
  await put(root, "opencode.json", "{}\n")
  const tip = await commitEverything(root)
  expect(await hostConfigurationSince(root, tip, head)).toEqual([])
  await gitOk(root, ["checkout", "-q", "plan"])
  await gitOk(root, ["merge", "-q", "--no-ff", "-m", "test: merge the base", tip])
  expect(await hostConfigurationSince(root, tip, "HEAD")).toEqual([])
})

test("hostConfigurationSince refuses two merge bases, naming both commits", async () => {
  const { root, base } = await repository()
  await gitOk(root, ["checkout", "-q", "-b", "left"])
  await put(root, "left.txt", "left\n")
  await commitEverything(root)
  await gitOk(root, ["checkout", "-q", "-b", "right", base])
  await put(root, "right.txt", "right\n")
  await commitEverything(root)
  await gitOk(root, ["checkout", "-q", "left"])
  await gitOk(root, ["merge", "-q", "--no-ff", "-m", "test: merge right", "right"])
  await gitOk(root, ["checkout", "-q", "right"])
  await gitOk(root, ["merge", "-q", "--no-ff", "-m", "test: merge left", "left~1"])
  const left = await revParse(root, "left")
  const right = await revParse(root, "right")
  const result = await git(root, ["merge-base", "--all", left, right])
  expect(result.stdout.trim().split("\n")).toHaveLength(2)
  const refusal = await hostConfigurationSince(root, left, right).catch((error: unknown) => error)
  expect(refusal).toBeInstanceOf(Error)
  const { message } = refusal as Error
  expect(message).toStartWith("refused: ")
  expect(message).toContain(left.slice(0, 10))
  expect(message).toContain(right.slice(0, 10))
})

test("hostConfigurationSince refuses histories with no merge base, naming both commits", async () => {
  const { root, base } = await repository()
  await gitOk(root, ["checkout", "-q", "--orphan", "other"])
  await put(root, "other.txt", "other\n")
  const orphan = await commitEverything(root)
  const refusal = await hostConfigurationSince(root, base, orphan).catch((error: unknown) => error)
  expect(refusal).toBeInstanceOf(Error)
  const { message } = refusal as Error
  expect(message).toStartWith("refused: ")
  expect(message).toContain(base.slice(0, 10))
  expect(message).toContain(orphan.slice(0, 10))
})

test("hostConfigurationRule names the paths and what the host does about them", () => {
  const rule = hostConfigurationRule([".claude/settings.json", "opencode.json"])
  expect(rule).toBe(
    ".claude/settings.json, opencode.json is host configuration, which OpenCode or Claude Code loads settings, programs or code from, so no factory role changes it and the host takes in no change of it; a person makes that change",
  )
})

test("hostConfigurationRule names at most eight paths and counts the rest", () => {
  const paths = Array.from(
    { length: NAMED_PATHS + UNNAMED_PATHS },
    (_, index) => `d${index}/.mcp.json`,
  )
  const rule = hostConfigurationRule(paths)
  expect(rule).toStartWith(
    `${paths.slice(0, NAMED_PATHS).join(", ")} and ${UNNAMED_PATHS} more is host configuration`,
  )
  expect(rule).not.toContain(`d${NAMED_PATHS}/.mcp.json`)
})

test("checkoutChangesSince includes ordinary changes and names each host configuration path once", async () => {
  const { root, base } = await repository()
  await put(root, ".claude/settings.json", "{}\n")
  await commitEverything(root)
  await put(root, ".claude/settings.json", '{"again":true}\n')
  await put(root, "tools/.mcp.json", "{}\n")
  await put(root, "docs/ordinary.md", "ordinary\n")
  const { changed, configuration } = await checkoutChangesSince(root, base)
  expect(changed).toContain("docs/ordinary.md")
  expect(configuration).toEqual([".claude/settings.json", "tools/.mcp.json"])
})

test("taskScopeRefusal gives the host configuration sentence first and the touches sentence only for the rest", async () => {
  const { root } = await repository()
  const both = taskScopeRefusal(root, ["notes.md", ".mcp.json"], ["src/a.ts"])
  expect(both).toStartWith(
    `Changes to host configuration are refused: ${hostConfigurationRule([".mcp.json"])}. Undo them: restore each path to what the task started from, in the index and in any commit you made; if the task cannot be done without such a change, report that as a blocker. Changes outside this task's touches are refused: notes.md. Edit only the exact files in touches (src/a.ts)`,
  )
  expect(taskScopeRefusal(root, [".mcp.json"], ["src/a.ts"])).not.toContain(
    "outside this task's touches",
  )
  expect(taskScopeRefusal(root, ["notes.md"], ["src/a.ts"])).toBe(
    "Changes outside this task's touches are refused: notes.md. Edit only the exact files in touches (src/a.ts); a task that needs another file is under-scoped, so report it as a blocker.",
  )
})
