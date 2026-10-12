import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { recordPlanRun, recordRollupRow } from "../src/status.ts"
import { ensureGitignore } from "../src/checkpoint.ts"

let base = ""

afterEach(async () => {
  if (base) await rm(base, { recursive: true, force: true })
  base = ""
})

async function scratch(): Promise<string> {
  base = join(tmpdir(), `makina-status-test-${Math.random().toString(36).slice(2)}`)
  await mkdir(base, { recursive: true })
  return base
}

describe("plan STATUS.md run records", () => {
  test("appends a Factory runs section", async () => {
    const planDir = await scratch()
    await writeFile(join(planDir, "STATUS.md"), "# Plan 0001 — status\n")
    await recordPlanRun(planDir, "completed 2/2")
    const text = await readFile(join(planDir, "STATUS.md"), "utf8")
    expect(text).toContain("## Factory runs")
    expect(text).toContain("- ")
    expect(text).toContain("completed 2/2")
    await recordPlanRun(planDir, "rerun completed")
    const text2 = await readFile(join(planDir, "STATUS.md"), "utf8")
    expect(text2).toContain("rerun completed")
    expect(text2.match(/## Factory runs/g)).toHaveLength(1)
  })
})

describe("roll-up board row update", () => {
  test("updates the matching plan row", async () => {
    const root = await scratch()
    const plansDir = join(root, "docs", "plans")
    await mkdir(plansDir, { recursive: true })
    await writeFile(
      join(plansDir, "STATUS.md"),
      "# Plans — roll-up board\n\n| Plan | Title | Status | Tasks | Outcome | Status doc |\n|---|---|---|---|---|---|\n| 0001 | Add math | 📋 Planned | 0/2 | outcome | [status](0001-add-math/STATUS.md) |\n",
    )
    const updated = await recordRollupRow(root, "0001-add-math", "✅ Complete", "2/2")
    expect(updated).toBe(true)
    const text = await readFile(join(plansDir, "STATUS.md"), "utf8")
    expect(text).toContain("✅ Complete")
    expect(text).toContain("| 2/2 |")
    expect(text).not.toContain("📋 Planned")
  })

  test("returns false when the board or row is absent", async () => {
    const root = await scratch()
    expect(await recordRollupRow(root, "0001-add-math", "✅ Complete", "2/2")).toBe(false)
    const plansDir = join(root, "docs", "plans")
    await mkdir(plansDir, { recursive: true })
    await writeFile(join(plansDir, "STATUS.md"), "# board\n\n| 0002 | other | 📋 Planned | 0/1 | x | y |\n")
    expect(await recordRollupRow(root, "0001-add-math", "✅ Complete", "2/2")).toBe(false)
  })
})

describe("gitignore coverage", () => {
  test("appends the rule only when not covered", async () => {
    const root = await scratch()
    await writeFile(join(root, ".gitignore"), "target/\n")
    expect(await ensureGitignore(root)).toBe(true)
    const text = await readFile(join(root, ".gitignore"), "utf8")
    expect(text).toContain("/.makina/factory/")
    expect(await ensureGitignore(root)).toBe(false)
  })

  test("respects existing coverage in several spellings", async () => {
    for (const rule of ["/.makina", ".makina", "/.makina/factory/", ".makina/factory"]) {
      const root = await scratch()
      await writeFile(join(root, ".gitignore"), `${rule}\n`)
      expect(await ensureGitignore(root)).toBe(false)
    }
  })
})