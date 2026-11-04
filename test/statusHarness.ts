import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"

export async function publishPlan(root: string, slug: string, statusText: string): Promise<void> {
  const dir = join(root, "docs", "plans", slug)
  await mkdir(join(dir, "tasks"), { recursive: true })
  await writeFile(join(dir, "STATUS.md"), statusText)
}

/** The roll-up board's table header and separator lines. */
export const BOARD_HEADER =
  "| Plan | Title | Status | Tasks | Outcome | Status doc |\n|---|---|---|---|---|---|\n"

export async function board(root: string, row: string): Promise<void> {
  const plansDir = join(root, "docs", "plans")
  await mkdir(plansDir, { recursive: true })
  await writeFile(join(plansDir, "STATUS.md"), `# Plans — roll-up board\n\n${BOARD_HEADER}${row}\n`)
}

/** Directory mode that grants nobody any access, making a directory unreadable. */
export const NO_ACCESS_MODE = 0o000
