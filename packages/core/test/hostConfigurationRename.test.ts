/** A role's shell may rename a plain directory that holds host configuration; the host's judgement refuses the result. */
import { expect, test } from "bun:test"
import { mkdir, rename, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { gitOk } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import {
  hostConfigurationCommitted,
  hostConfigurationRule,
  hostConfigurationUncommitted,
  taskScopeRefusal,
} from "../src/hostConfigurationChanges.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-host-configuration-rename-")

/** The tracked host configuration below `pkg`, and where it is after the directory is renamed. */
const BEFORE = "pkg/.claude/settings.json"
const AFTER = "pkgX/.claude/settings.json"

/** Write `text` to `path` below `root`, making its directories. */
async function put(root: string, path: string, text: string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true })
  await writeFile(join(root, path), text)
}

/** Commit everything in the working tree of `root`, ignoring nothing, and return the new head. */
async function commitEverything(root: string, subject: string): Promise<string> {
  await gitOk(root, ["add", "-f", "-A"])
  await gitOk(root, ["commit", "-q", "-m", subject])
  return revParse(root, "HEAD")
}

/** A repository whose tracked `pkg` holds host configuration below it beside an ordinary file. */
async function packageRepository(): Promise<{ root: string; base: string }> {
  const root = await scratch()
  await initTestRepository(root)
  await put(root, BEFORE, "{}\n")
  await put(root, "pkg/a.ts", "export const a = 1\n")
  return { root, base: await commitEverything(root, "test: base") }
}

test("a plain directory renamed uncommitted names the host configuration below it at both places, and the task scope refuses with both named", async () => {
  const { root } = await packageRepository()
  await rename(join(root, "pkg"), join(root, "pkgX"))
  expect(await hostConfigurationUncommitted(root)).toEqual([BEFORE, AFTER])
  const outside = [BEFORE, "pkg/a.ts", AFTER, "pkgX/a.ts"]
  const refusal = taskScopeRefusal(root, outside, ["src/x.ts"])
  expect(refusal).toStartWith(
    `Changes to host configuration are refused: ${hostConfigurationRule([BEFORE, AFTER])}.`,
  )
  expect(refusal).toContain("Changes outside this task's touches are refused: pkg/a.ts, pkgX/a.ts.")
})

test("a plain directory renamed and committed names the host configuration below it at both places, whatever diff.renames says", async () => {
  const { root, base } = await packageRepository()
  await gitOk(root, ["config", "diff.renames", "true"])
  await gitOk(root, ["mv", "pkg", "pkgX"])
  const head = await commitEverything(root, "test: rename")
  expect(await hostConfigurationCommitted(root, base, head)).toEqual([BEFORE, AFTER])
})
