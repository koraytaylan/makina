import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

export class RollupError extends Error {}

function stamp(): string {
  return new Date().toISOString().replace("T", " ").replace(/\.\d+Z$/, "Z")
}

/** Append a run line to the plan's STATUS.md under a `## Factory runs` section. */
export async function recordPlanRun(planDir: string, line: string): Promise<void> {
  const path = join(planDir, "STATUS.md")
  let text = ""
  try {
    text = await readFile(path, "utf8")
  } catch {
    text = "# Plan status\n"
  }
  const heading = "## Factory runs"
  const entry = `- ${stamp()} — ${line}`
  if (!text.includes(heading)) {
    text = text.replace(/\n*$/, "\n") + `\n${heading}\n\n${entry}\n`
  } else {
    text = text.replace(/\n*$/, "\n") + `${entry}\n`
  }
  await writeFile(path, text)
}

/**
 * Update the plan's row in the `docs/plans/STATUS.md` roll-up board, if one
 * exists. Returns false when the board or the row is absent (best effort —
 * the plan's own STATUS.md is the authoritative record).
 */
export async function recordRollupRow(root: string, slug: string, status: string, tasks: string): Promise<boolean> {
  const path = join(root, "docs", "plans", "STATUS.md")
  let text: string
  try {
    text = await readFile(path, "utf8")
  } catch {
    return false
  }
  const number = slug.split("-")[0]
  const lines = text.split("\n")
  let found = false
  for (let i = 0; i < lines.length; i++) {
    const cells = lines[i].split("|").map((cell) => cell.trim())
    if (cells.length >= 6 && cells[1] === number) {
      cells[3] = status
      cells[4] = tasks
      lines[i] = cells.join(" | ").replace(/^\|/, "|").replace(/ $/, "")
      if (!lines[i].startsWith("|")) lines[i] = "|" + lines[i]
      found = true
      break
    }
  }
  if (!found) return false
  await writeFile(path, lines.join("\n"))
  return true
}