import { expect, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { ensureGitignore } from "../src/checkpointIgnore.ts"
import { statusClean } from "../src/gitStatus.ts"
import { commitAll } from "../src/gitTree.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-checkpoint-")
let root = ""

const SCAFFOLD_IGNORE = "/*\n!/.gitignore\n"

async function repository(): Promise<void> {
  root = await scratch()
  await initTestRepository(root)
}

test("a committed nested scaffold already covers factory state and settings", async () => {
  await repository()
  await mkdir(join(root, ".makina"), { recursive: true })
  await writeFile(join(root, ".makina", ".gitignore"), SCAFFOLD_IGNORE)
  await commitAll(root, "chore: scaffold makina")
  expect(await ensureGitignore(root)).toBe(false)
  expect(await Bun.file(join(root, ".gitignore")).exists()).toBe(false)
})

test("a legacy scaffold exception is repaired before coverage is evaluated", async () => {
  await repository()
  await mkdir(join(root, ".makina"), { recursive: true })
  await writeFile(join(root, ".makina", ".gitignore"), `${SCAFFOLD_IGNORE}!/factory.toml\n`)
  await commitAll(root, "chore: scaffold makina")
  expect(await ensureGitignore(root)).toBe(true)
  expect(await readFile(join(root, ".makina", ".gitignore"), "utf8")).toBe(SCAFFOLD_IGNORE)
  expect(await Bun.file(join(root, ".gitignore")).exists()).toBe(false)
})

test("untracked or per-user ignore sources do not count as shared coverage", async () => {
  await repository()
  await mkdir(join(root, ".makina"), { recursive: true })
  await writeFile(join(root, ".makina", ".gitignore"), SCAFFOLD_IGNORE)
  await mkdir(join(root, ".git", "info"), { recursive: true })
  await writeFile(join(root, ".git", "info", "exclude"), "/.makina/\n")
  expect(await ensureGitignore(root)).toBe(true)
  const text = await readFile(join(root, ".gitignore"), "utf8")
  expect(text).toContain("/.makina/factory/")
  expect(text).toContain("/.makina/factory.toml")
})

test.each(["/.makina", ".makina", "/.makina/", ".makina/"])(
  "a whole-directory rule %s covers the local settings without a redundant rule",
  async (rule) => {
    await repository()
    await writeFile(join(root, ".gitignore"), `${rule}\n`)
    expect(await ensureGitignore(root)).toBe(false)
    expect(await readFile(join(root, ".gitignore"), "utf8")).toBe(`${rule}\n`)
  },
)

test.each(["/.makina/factory/", ".makina/factory"])(
  "a factory-state rule %s beside the settings rule needs nothing appended",
  async (rule) => {
    await repository()
    await writeFile(join(root, ".gitignore"), `${rule}\n/.makina/factory.toml\n`)
    expect(await ensureGitignore(root)).toBe(false)
  },
)

test("missing state and settings rules are appended once", async () => {
  await repository()
  await writeFile(join(root, ".gitignore"), "target/\n")
  expect(await ensureGitignore(root)).toBe(true)
  const text = await readFile(join(root, ".gitignore"), "utf8")
  expect(text).toContain("/.makina/factory/")
  expect(text).toContain("/.makina/factory.toml")
  expect(await ensureGitignore(root)).toBe(false)
})

test("local factory settings never mark a checkout dirty", async () => {
  await repository()
  await ensureGitignore(root)
  await commitAll(root, "chore: ignore factory settings")
  await mkdir(join(root, ".makina"), { recursive: true })
  await writeFile(join(root, ".makina", "factory.toml"), 'base_branch = "main"\n')
  expect(await statusClean(root)).toBe(true)
  await writeFile(join(root, "README.md"), "real change\n")
  expect(await statusClean(root)).toBe(false)
})

test("a negated committed rule leaves the settings uncovered", async () => {
  await repository()
  await writeFile(join(root, ".gitignore"), "/.makina/factory/\n.makina/*\n!.makina/factory.toml\n")
  await commitAll(root, "chore: ignore rules")
  expect(await ensureGitignore(root)).toBe(true)
  expect(await readFile(join(root, ".gitignore"), "utf8")).toEndWith("/.makina/factory.toml\n")
})
