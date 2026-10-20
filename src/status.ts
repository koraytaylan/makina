import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import {
  completeStatusPattern,
  factoryRunsHeadingPattern,
  failedStatusPattern,
  frontmatterHeaderPattern,
  sectionHeadingPattern,
  taskStatusBulletPattern,
  timestampMillisecondsPattern,
  trailingNewlinesPattern,
  trailingPeriodPattern,
} from "./patterns.ts"
import { normalizePlanStatus, readFrontmatter, withFrontmatter } from "./plan.ts"
import type { PlanStatus } from "./types.ts"

const MINIMUM_PLAN_STATUS_COLUMNS = 6

function stamp(): string {
  return new Date().toISOString().replace("T", " ").replace(timestampMillisecondsPattern, "Z")
}

/** The roll-up board cell for a completed plan. */
export const ROLLUP_COMPLETE = "✅ Complete"

/**
 * Lenient STATUS.md frontmatter: a present but broken block reads as `{}` so a
 * legacy or damaged record cannot break the roll-up; `undefined` means no block.
 */
function frontmatter(text: string): Record<string, unknown> | undefined {
  try {
    return readFrontmatter(text)?.meta
  } catch {
    return {}
  }
}

/**
 * A STATUS.md document split around its `## Factory runs` section, so that
 * `before + heading + runs + after` reproduces the text exactly. The section
 * runs from the heading line to the next level-one or level-two heading.
 */
export interface FactoryRunsSections {
  /** Text before the heading line, or the whole document when it has no section. */
  before: string
  /** The heading line itself, absent when the document has no runs section. */
  heading?: string
  /** The section content after the heading line, up to the next section heading. */
  runs: string
  /** Every later section, verbatim. */
  after: string
}

/** Locate the first anchored `## Factory runs` heading and the extent of its section. */
export function factoryRunsSections(text: string): FactoryRunsSections {
  const match = factoryRunsHeadingPattern.exec(text)
  if (!match) {
    return { before: text, runs: "", after: "" }
  }
  const rest = text.slice(match.index + match[0].length)
  const next = rest.search(sectionHeadingPattern)
  return {
    before: text.slice(0, match.index),
    heading: match[0],
    runs: next === -1 ? rest : rest.slice(0, next),
    after: next === -1 ? "" : rest.slice(next),
  }
}

/**
 * Append a run line to the end of STATUS.md's Factory runs section, creating
 * the section at the end of the document when absent, and abbreviating
 * home-directory paths for portable records. Later sections stay untouched.
 */
export async function recordPlanRun(planDir: string, line: string): Promise<void> {
  const path = join(planDir, "STATUS.md")
  let text = ""
  try {
    text = await readFile(path, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error
    }
    text = "# Plan status\n"
  }
  const entry = `- ${stamp()} — ${line.replaceAll(`${homedir()}/`, "~/")}`
  const sections = factoryRunsSections(text)
  if (sections.heading === undefined) {
    text = `${text.replace(trailingNewlinesPattern, "\n")}\n## Factory runs\n\n${entry}\n`
  } else {
    const runs = `${sections.runs.replace(trailingNewlinesPattern, "\n")}${entry}\n`
    text = `${sections.before}${sections.heading}${runs}${sections.after === "" ? "" : `\n${sections.after}`}`
  }
  await writeFile(path, text)
}

/** Set Markdown frontmatter status, adding the block when absent; missing files are left untouched. */
export async function writeStatusMarker(path: string, status: string): Promise<void> {
  const text = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") {
      throw error
    }
  })
  if (text === undefined) {
    return
  }
  const updated = frontmatterHeaderPattern.test(text)
    ? withFrontmatter(text, { status })
    : `---\nstatus: ${status}\n---\n${text}`
  await writeFile(path, updated)
}

/** Read STATUS.md status; a legacy bullet is used only when no frontmatter block exists. */
export async function readPlanStatusMarker(planDir: string): Promise<PlanStatus | undefined> {
  const text = await readFile(join(planDir, "STATUS.md"), "utf8").catch(() => undefined)
  if (text === undefined) {
    return undefined
  }
  const meta = frontmatter(text)
  const fromYaml = normalizePlanStatus(meta?.status)
  if (meta !== undefined) {
    return fromYaml
  }
  const bullet = taskStatusBulletPattern.exec(text)
  return bullet
    ? normalizePlanStatus(bullet[1].trim().replace(trailingPeriodPattern, "").toLowerCase())
    : undefined
}

/** The roll-up board's status cell for a plan number, if the board has a row. */
export async function readRollupStatus(
  root: string,
  slug: string,
): Promise<PlanStatus | undefined> {
  const text = await readFile(join(root, "docs", "plans", "STATUS.md"), "utf8").catch(
    () => undefined,
  )
  if (text === undefined) {
    return undefined
  }
  const number = slug.split("-")[0]
  for (const line of text.split("\n")) {
    const cells = line.split("|").map((cell) => cell.trim())
    if (cells.length >= MINIMUM_PLAN_STATUS_COLUMNS && cells[1] === number) {
      return rollupCellStatus(cells[3])
    }
  }
  return undefined
}

/**
 * Classify a roll-up status cell. Only the explicit completion pattern reads as
 * `completed`, so an unrecognized cell can never release a dependent plan.
 */
function rollupCellStatus(cell: string): PlanStatus {
  if (completeStatusPattern.test(cell)) {
    return "completed"
  }
  if (failedStatusPattern.test(cell)) {
    return "failed"
  }
  return normalizePlanStatus(cell) === "in_progress" ? "in_progress" : "todo"
}

/**
 * Update the plan's row in the `docs/plans/STATUS.md` roll-up board, appending
 * one when it is missing, creating the board when necessary so both completion
 * records are always present.
 */
export async function recordRollupRow(
  root: string,
  slug: string,
  status: string,
  tasks: string,
): Promise<boolean> {
  const path = join(root, "docs", "plans", "STATUS.md")
  const number = slug.split("-")[0]
  // Read once per invocation: appending must see the row a prior plan added.
  await mkdir(join(root, "docs", "plans"), { recursive: true })
  const text = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") {
      throw error
    }
    return "# Plans\n\n| Plan | Title | Status | Tasks | Outcome | Status doc |\n|---|---|---|---|---|---|\n"
  })
  const lines = text.split("\n")
  let rowUpdated = false
  for (let i = 0; i < lines.length; i++) {
    const cells = lines[i].split("|").map((cell) => cell.trim())
    if (cells.length >= MINIMUM_PLAN_STATUS_COLUMNS && cells[1] === number) {
      cells[3] = status
      cells[4] = tasks
      // Rebuild from the split cells; the line always has the leading pipe.
      lines[i] = `| ${cells.slice(1).join(" | ")}`
      rowUpdated = true
      break
    }
  }
  if (rowUpdated) {
    await writeFile(path, lines.join("\n"))
    return true
  }
  // Board present but no row for this plan: append one so the two records
  // stay aligned at completion.
  const row = `| ${number} | ${slug} | ${status} | ${tasks} | — | [status](${slug}/STATUS.md) |`
  await writeFile(path, `${text.replace(trailingNewlinesPattern, "\n") + row}\n`)
  return true
}

/** Dependency-release decision requiring agreement between the plan board and shared roll-up. */
export interface PlanStatusAssessment {
  /** The plan's own STATUS.md marker, when it has one. */
  own?: PlanStatus
  /** The docs/plans/STATUS.md roll-up marker, when the board has a row. */
  rollup?: PlanStatus
  /** True only when both records agree on `completed`. */
  completed: boolean
  /** A human-readable account of the assessment, for the refusal message. */
  detail: string
}

/**
 * Assess whether a plan is complete: the plan's own STATUS.md and the
 * docs/plans/STATUS.md roll-up row must agree, and only then can a dependent
 * plan start. Unaligned records refuse the run rather than guessing.
 */
export async function assessPlanCompletion(
  root: string,
  slug: string,
): Promise<PlanStatusAssessment> {
  const dir = join(root, "docs", "plans", slug)
  const [own, rollup] = await Promise.all([readPlanStatusMarker(dir), readRollupStatus(root, slug)])
  if (own === undefined || rollup === undefined) {
    return {
      own,
      rollup,
      completed: false,
      detail: `missing completion record in ${own === undefined ? `${slug}/STATUS.md` : "docs/plans/STATUS.md"}`,
    }
  }
  if (own !== rollup) {
    return {
      own,
      rollup,
      completed: false,
      detail: `${slug} is unaligned: STATUS.md says '${own}' but the roll-up row says '${rollup}'`,
    }
  }
  const agreed = own
  return {
    own,
    rollup,
    completed: agreed === "completed",
    detail: `${slug} is '${agreed}'`,
  }
}

/**
 * Refuse a run whose plan-level dependencies are not completed. Each
 * dependency must live under docs/plans/ and be marked complete in both its
 * own STATUS.md and the roll-up board. Returns undefined when every
 * dependency is satisfied.
 */
export async function planStatusError(
  root: string,
  slug: string,
  dependsOn: string[],
): Promise<string | undefined> {
  const blocking: string[] = []
  const missing: string[] = []
  const dependencies = await Promise.all(
    dependsOn.map(async (dep) => {
      const present = await readdir(join(root, "docs", "plans", dep)).then(
        () => true,
        () => false,
      )
      if (!present) {
        return { dep, present, detail: undefined }
      }
      const assessment = await assessPlanCompletion(root, dep)
      return { dep, present, detail: assessment.completed ? undefined : assessment.detail }
    }),
  )
  for (const dependency of dependencies) {
    if (!dependency.present) {
      missing.push(dependency.dep)
    } else if (dependency.detail !== undefined) {
      blocking.push(dependency.detail)
    }
  }
  if (missing.length === 0 && blocking.length === 0) {
    return undefined
  }
  return [
    `refused: plan '${slug}' depends on ${dependsOn.join(", ")} and cannot start yet`,
    ...missing.map((dep) => `- ${dep}: no plan directory at docs/plans/${dep}`),
    ...blocking.map((detail) => `- ${detail}`),
  ].join("\n")
}
