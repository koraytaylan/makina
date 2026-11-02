import { mkdir, readFile, stat, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { errorCode } from "./errorMessage.ts"
import { isAbsentPathError, unlessAbsent } from "./fsPath.ts"
import {
  completeStatusPattern,
  factoryRunsHeadingPattern,
  failedStatusPattern,
  planDirectoryPattern,
  planStatusBulletPattern,
  rollupStatusLinkPattern,
  sectionHeadingPattern,
  tableCellSeparatorPattern,
  tableDelimiterCellPattern,
  timestampMillisecondsPattern,
  trailingLineBreaksPattern,
  trailingPeriodPattern,
} from "./patterns.ts"
import {
  frontmatterFailure,
  normalizePlanStatus,
  readFrontmatter,
  withFrontmatterBlock,
} from "./plan.ts"
import {
  PLAN_ROLLUP_RECORD,
  PLAN_STATUS_DOCUMENT,
  planDirPath,
  planRecordDir,
  planStatusPath,
  plansDirPath,
  rollupPath,
} from "./planPaths.ts"
import type { PlanStatus, TaskStatus } from "./types.ts"

/** Columns of the roll-up table: Plan, Title, Status, Tasks, Outcome and Status doc. */
const ROLLUP_COLUMNS = 6
/** The roll-up table's header row, written when a board has no roll-up table yet. */
const ROLLUP_HEADER = "| Plan | Title | Status | Tasks | Outcome | Status doc |"
/** The GFM delimiter row under {@link ROLLUP_HEADER}, one cell per roll-up column. */
const ROLLUP_DELIMITER = `|${"---|".repeat(ROLLUP_COLUMNS)}`
/** Title of a roll-up board the host creates. */
const ROLLUP_TITLE = "# Plans"
/** Roll-up cell indices from {@link rollupCells} (cell 0 is the empty edge before the leading pipe). */
const ROLLUP_NUMBER_CELL = 1
const ROLLUP_TITLE_CELL = 2
const ROLLUP_STATUS_CELL = 3
const ROLLUP_TASKS_CELL = 4

function stamp(): string {
  return new Date().toISOString().replace("T", " ").replace(timestampMillisecondsPattern, "Z")
}

/**
 * A document's line ending: CRLF when it uses any, else LF, so a host write
 * never mixes bare LF lines into a CRLF record.
 */
function documentLineEnding(text: string): "\r\n" | "\n" {
  return text.includes("\r\n") ? "\r\n" : "\n"
}

/** The roll-up board cell for a completed plan. */
const ROLLUP_COMPLETE = "✅ Complete"

/**
 * Lenient STATUS.md frontmatter: a present block that is not a YAML mapping
 * reads as `{ invalid }`, the same account the plan loader gives (invalid YAML
 * with its parser detail, or valid YAML that is not a mapping), so a damaged
 * record is reported as such without breaking the roll-up; `undefined` means
 * no block.
 */
function frontmatter(
  text: string,
): { meta: Record<string, unknown> } | { invalid: string } | undefined {
  try {
    const document = readFrontmatter(text)
    return document === undefined ? undefined : { meta: document.meta }
  } catch (error) {
    return { invalid: frontmatterFailure(error) }
  }
}

/**
 * Read a record file, `undefined` only when the path is provably absent
 * (ENOENT/ENOTDIR); any other failure (EACCES, EISDIR, EIO, ...) yields its
 * code, so an unreadable record is never reported as a missing one.
 */
async function readRecordText(path: string): Promise<string | undefined | { unreadable: string }> {
  try {
    return await readFile(path, "utf8")
  } catch (error) {
    return isAbsentPathError(error) ? undefined : { unreadable: errorCode(error) }
  }
}

/**
 * Read a record a writer is about to update, `fallback` only when the path is
 * provably absent (ENOENT/ENOTDIR, the same policy as `readRecordText`); any
 * other failure (EACCES, EISDIR, EIO, ...) is rethrown so a writer never
 * overwrites a record it could not read.
 */
function readRecordOr<T>(path: string, fallback: T): Promise<string | T> {
  return unlessAbsent(readFile(path, "utf8"), fallback)
}

/**
 * A STATUS.md document split around its `## Factory runs` section, so that
 * `before + heading + runs + after` reproduces the text exactly. The section
 * runs from the heading line to the next level-one or level-two heading.
 */
interface FactoryRunsSections {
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
function factoryRunsSections(text: string): FactoryRunsSections {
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
async function recordPlanRun(planDir: string, line: string): Promise<void> {
  const path = planStatusPath(planDir)
  let text = await readRecordOr(path, "# Plan status\n")
  const entry = `- ${stamp()} — ${line.replaceAll(`${homedir()}/`, "~/")}`
  const eol = documentLineEnding(text)
  const sections = factoryRunsSections(text)
  if (sections.heading === undefined) {
    text = `${text.replace(trailingLineBreaksPattern, eol)}${eol}## Factory runs${eol}${eol}${entry}${eol}`
  } else {
    const runs = `${sections.runs.replace(trailingLineBreaksPattern, eol)}${entry}${eol}`
    text = `${sections.before}${sections.heading}${runs}${sections.after === "" ? "" : `${eol}${sections.after}`}`
  }
  await writeFile(path, text)
}

/** Set Markdown frontmatter status, adding the block when absent; missing files are left untouched. */
async function writeStatusMarker(path: string, status: PlanStatus | TaskStatus): Promise<void> {
  const text = await readRecordOr(path, undefined)
  if (text === undefined) {
    return
  }
  await writeFile(path, withFrontmatterBlock(text, { status }, documentLineEnding(text)))
}

/**
 * What a plan's own STATUS.md records: no file, a file that cannot be read
 * (`code` is its errno code), a file whose status is empty, missing or
 * unrecognized (`raw` is the authored value, absent when there is none;
 * `invalid` describes a frontmatter block that is not a YAML mapping, such as
 * `frontmatter must be a mapping` or `frontmatter is not valid YAML: ...`), or
 * a recognized status. Only `status` can release work.
 */
type PlanStatusRecord =
  | { kind: "absent" }
  | { kind: "unreadable"; code: string }
  | { kind: "unrecognized"; raw?: string; invalid?: string }
  | { kind: "status"; status: PlanStatus }

/** The authored text of a status value, `undefined` when it is missing or blank. */
function rawStatus(value: unknown): string | undefined {
  if (value === undefined || value === null) {
    return undefined
  }
  const raw = (typeof value === "string" ? value : JSON.stringify(value)).trim()
  return raw === "" ? undefined : raw
}

/** Classify a raw status value, failing closed to `unrecognized`. */
function statusRecord(raw: string | undefined, status: PlanStatus | undefined): PlanStatusRecord {
  return status === undefined ? { kind: "unrecognized", raw } : { kind: "status", status }
}

/** Read STATUS.md status and why it is absent; see {@link planStatusRecordFromText}. */
async function readPlanStatusRecord(planDir: string): Promise<PlanStatusRecord> {
  const text = await readRecordText(planStatusPath(planDir))
  if (text === undefined) {
    return { kind: "absent" }
  }
  if (typeof text !== "string") {
    return { kind: "unreadable", code: text.unreadable }
  }
  return planStatusRecordFromText(text)
}

/**
 * The status of STATUS.md `text`; a legacy bullet is used only when no
 * frontmatter block exists. A legacy bullet matching the roll-up's explicit
 * completion pattern (such as `✅ Complete`) reads as completed, exactly as the
 * roll-up cell does; frontmatter values keep the canonical normalization.
 */
function planStatusRecordFromText(text: string): PlanStatusRecord {
  const block = frontmatter(text)
  if (block !== undefined && "invalid" in block) {
    return { kind: "unrecognized", invalid: block.invalid }
  }
  if (block !== undefined) {
    return statusRecord(rawStatus(block.meta.status), normalizePlanStatus(block.meta.status))
  }
  const bullet = planStatusBulletPattern.exec(text)?.groups?.status
  // normalizePlanStatus lowercases; trimming first lets a trailing period strip before trailing spaces.
  const raw = rawStatus(bullet?.trim().replace(trailingPeriodPattern, ""))
  if (raw === undefined) {
    return { kind: "unrecognized" }
  }
  return statusRecord(raw, completeStatusPattern.test(raw) ? "completed" : normalizePlanStatus(raw))
}

/** Read STATUS.md status, `undefined` when the record is absent, unreadable or its status is unrecognized. */
async function readPlanStatusMarker(planDir: string): Promise<PlanStatus | undefined> {
  const record = await readPlanStatusRecord(planDir)
  return record.kind === "status" ? record.status : undefined
}

/** Why a plan's own STATUS.md yields no status, for a refusal; `undefined` when it does. */
function planStatusRecordProblem(slug: string, record: PlanStatusRecord): string | undefined {
  if (record.kind === "unreadable") {
    return `${slug}/${PLAN_STATUS_DOCUMENT} is unreadable (${record.code})`
  }
  if (record.kind !== "unrecognized") {
    return undefined
  }
  if (record.invalid !== undefined) {
    return `${slug}/${PLAN_STATUS_DOCUMENT} ${record.invalid}`
  }
  return record.raw === undefined
    ? `${slug}/${PLAN_STATUS_DOCUMENT} has no status`
    : `${slug}/${PLAN_STATUS_DOCUMENT} status '${record.raw}' is not a recognized plan status`
}

/**
 * The trimmed inner cells of one GFM table line: split only on unescaped pipes,
 * so a cell's `\|` stays inside it with its escape intact, and without the
 * empty edges outside a leading and a closing pipe.
 */
function tableLineCells(line: string): string[] {
  const cells = line.trim().split(tableCellSeparatorPattern)
  return cells
    .slice(cells[0] === "" ? 1 : 0, cells.length > 1 && cells.at(-1) === "" ? -1 : undefined)
    .map((cell) => cell.trim())
}

/**
 * The cells of one roll-up table line, led by an empty cell standing for the
 * edge before the leading pipe, so every row — with or without a leading or a
 * closing pipe — shares the same cell indices; `undefined` for a line with
 * fewer than {@link ROLLUP_COLUMNS} inner cells, such as a narrower legend table.
 */
function rollupCells(line: string): string[] | undefined {
  const inner = tableLineCells(line)
  return inner.length >= ROLLUP_COLUMNS ? ["", ...inner] : undefined
}

/**
 * The plan a roll-up row names: the slug in its status-doc link, else a Title
 * cell that is itself a plan directory name; `undefined` for a hand-written
 * row that names no plan.
 */
function rollupRowPlan(cells: string[]): string | undefined {
  for (const cell of cells.slice(ROLLUP_TITLE_CELL + 1)) {
    const slug = rollupStatusLinkPattern.exec(cell)?.groups?.slug
    if (slug !== undefined) {
      return slug
    }
  }
  const title = cells[ROLLUP_TITLE_CELL]
  return planDirectoryPattern.test(title) ? title : undefined
}

/** Where a plan's roll-up row is: its line index, absent, or ambiguous between several rows. */
type BoardRowLocation =
  | { kind: "row"; index: number; cells: string[] }
  | { kind: "missing" }
  | { kind: "ambiguous"; rows: number }

/** A board row's location, or why the board itself could not be read. */
type RollupRowLocation = BoardRowLocation | { kind: "unreadable"; code: string }

/**
 * Locate a plan's row by its full slug. A row naming no plan is used by plan
 * number only when it is the board's sole row with that number; any other
 * shared number, or several rows naming the same plan, is ambiguous so the
 * caller fails closed instead of reading or overwriting another plan's row.
 */
function locateRollupRow(lines: string[], slug: string): BoardRowLocation {
  const number = slug.split("-")[0]
  const named: { index: number; cells: string[] }[] = []
  const numbered: { index: number; cells: string[]; plan?: string }[] = []
  for (const [index, line] of lines.entries()) {
    const cells = rollupCells(line)
    if (cells === undefined) {
      continue
    }
    const plan = rollupRowPlan(cells)
    if (plan === slug) {
      named.push({ index, cells })
    }
    if (cells[ROLLUP_NUMBER_CELL] === number) {
      numbered.push({ index, cells, plan })
    }
  }
  if (named.length > 1) {
    return { kind: "ambiguous", rows: named.length }
  }
  if (named.length === 1) {
    return { kind: "row", ...named[0] }
  }
  const anonymous = numbered.filter((row) => row.plan === undefined)
  if (anonymous.length === 0) {
    return { kind: "missing" }
  }
  if (numbered.length > 1) {
    return { kind: "ambiguous", rows: numbered.length }
  }
  return { kind: "row", index: anonymous[0].index, cells: anonymous[0].cells }
}

/** Whether a table line is a GFM delimiter row: every cell is dashes with optional alignment colons. */
function tableDelimiterRow(line: string): boolean {
  const inner = tableLineCells(line)
  return inner.length > 0 && inner.every((cell) => tableDelimiterCellPattern.test(cell))
}

/**
 * The index of the last line of the board's first roll-up table — a header row
 * followed by a delimiter row, then every contiguous pipe line — or
 * `undefined` when the board has no such table.
 */
function rollupTableEnd(lines: string[]): number | undefined {
  const header = lines.findIndex(
    (line, index) =>
      rollupCells(line) !== undefined &&
      index + 1 < lines.length &&
      tableDelimiterRow(lines[index + 1]),
  )
  if (header === -1) {
    return undefined
  }
  let end = header + 1
  while (end + 1 < lines.length && lines[end + 1].trimStart().startsWith("|")) {
    end += 1
  }
  return end
}

/** A new roll-up table holding `rows`, its lines joined and terminated with `eol`. */
function rollupTable(eol: string, ...rows: string[]): string {
  return [ROLLUP_HEADER, ROLLUP_DELIMITER, ...rows].map((line) => `${line}${eol}`).join("")
}

/**
 * The board text with a new row inside its roll-up table, directly after the
 * table's last line, so a later section such as a legend stays below it;
 * without a table, a new table holding the row is appended at the end after a
 * blank line, so it never runs on as part of the preceding paragraph. The
 * board's line ending is kept.
 */
function boardWithRow(text: string, row: string): string {
  const eol = documentLineEnding(text)
  const lines = text.split("\n")
  const end = rollupTableEnd(lines)
  if (end === undefined) {
    const body = text.replace(trailingLineBreaksPattern, "")
    return `${body === "" ? "" : `${body}${eol}${eol}`}${rollupTable(eol, row)}`
  }
  const carriageReturn = eol === "\r\n" ? "\r" : ""
  if (end === lines.length - 1) {
    // The table ends the file without a line break: terminate it, then the new row.
    lines[end] = `${lines[end]}${carriageReturn}`
    lines.push(`${row}${carriageReturn}`, "")
  } else {
    lines.splice(end + 1, 0, `${row}${carriageReturn}`)
  }
  return lines.join("\n")
}

/** The location of a plan's row in the roll-up board, `missing` without a board, `unreadable` with its code. */
async function readRollupRow(root: string, slug: string): Promise<RollupRowLocation> {
  const text = await readRecordText(rollupPath(root))
  if (text === undefined) {
    return { kind: "missing" }
  }
  if (typeof text !== "string") {
    return { kind: "unreadable", code: text.unreadable }
  }
  return locateRollupRow(text.split("\n"), slug)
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
 * @throws {Error} When several rows could belong to the plan, rather than
 *   overwriting another plan's row.
 */
async function recordRollupRow(
  root: string,
  slug: string,
  status: string,
  tasks: string,
): Promise<void> {
  const path = rollupPath(root)
  const number = slug.split("-")[0]
  // Read once per invocation: appending must see the row a prior plan added.
  await mkdir(plansDirPath(root), { recursive: true })
  const text = await readRecordOr(path, `${ROLLUP_TITLE}\n\n${rollupTable("\n")}`)
  const lines = text.split("\n")
  const location = locateRollupRow(lines, slug)
  if (location.kind === "ambiguous") {
    throw new Error(
      `refused: ${PLAN_ROLLUP_RECORD} has ${location.rows} rows that could belong to ${slug}; give each plan one row naming its status doc`,
    )
  }
  if (location.kind === "row") {
    const { cells } = location
    cells[ROLLUP_STATUS_CELL] = status
    cells[ROLLUP_TASKS_CELL] = tasks
    // Rebuild from the inner cells, each with its escapes unchanged, closing with one pipe
    // even for a row written without one and keeping a CRLF board's carriage return.
    const carriageReturn = lines[location.index].endsWith("\r") ? "\r" : ""
    lines[location.index] = `| ${cells.slice(1).join(" | ")} |${carriageReturn}`
    await writeFile(path, lines.join("\n"))
    return
  }
  // Board present but no row for this plan: add one inside the table so the
  // two records stay aligned at completion.
  const row = `| ${number} | ${slug} | ${status} | ${tasks} | — | [status](${slug}/${PLAN_STATUS_DOCUMENT}) |`
  await writeFile(path, boardWithRow(text, row))
}

/** Dependency-release decision requiring agreement between the plan board and shared roll-up. */
interface PlanStatusAssessment {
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
 * Name both disagreeing records, quoting the roll-up cell as written so a
 * fail-closed classification (an unrecognized cell reads as `todo`) never
 * misnames what the row says; the reading is added only when it differs.
 */
function unalignedDetail(slug: string, own: PlanStatus, cell: string, rollup: PlanStatus): string {
  const reading = normalizePlanStatus(cell) === rollup ? "" : ` reads as '${rollup}'`
  return `${slug} is unaligned: ${PLAN_STATUS_DOCUMENT} says '${own}' but the roll-up row status '${cell}'${reading}`
}

/**
 * Assess whether a plan is complete: the plan's own STATUS.md and the
 * docs/plans/STATUS.md roll-up row must agree, and only then can a dependent
 * plan start. Unaligned records refuse the run rather than guessing.
 */
async function assessPlanCompletion(root: string, slug: string): Promise<PlanStatusAssessment> {
  const dir = planDirPath(root, slug)
  const [record, location] = await Promise.all([
    readPlanStatusRecord(dir),
    readRollupRow(root, slug),
  ])
  const own = record.kind === "status" ? record.status : undefined
  if (location.kind === "ambiguous") {
    return {
      own,
      completed: false,
      detail: `${slug} has ${location.rows} ambiguous rows in ${PLAN_ROLLUP_RECORD}`,
    }
  }
  const cell = location.kind === "row" ? location.cells[ROLLUP_STATUS_CELL].trim() : ""
  const rollup = location.kind === "row" ? rollupCellStatus(cell) : undefined
  if (own === undefined || rollup === undefined) {
    // Name every absent or unreadable record, so fixing one never meets a second refusal for the other;
    // an existing STATUS.md is never reported missing, only its unrecognized status.
    const absent: string[] = []
    if (record.kind === "absent") {
      absent.push(`${slug}/${PLAN_STATUS_DOCUMENT}`)
    }
    if (location.kind === "missing") {
      absent.push(PLAN_ROLLUP_RECORD)
    }
    const problems = [
      ...(absent.length > 0 ? [`missing completion record in ${absent.join(" and ")}`] : []),
      ...[planStatusRecordProblem(slug, record)].filter((problem) => problem !== undefined),
      ...(location.kind === "unreadable"
        ? [`${PLAN_ROLLUP_RECORD} is unreadable (${location.code})`]
        : []),
    ]
    return { own, rollup, completed: false, detail: problems.join("; ") }
  }
  if (own !== rollup) {
    return { own, rollup, completed: false, detail: unalignedDetail(slug, own, cell, rollup) }
  }
  return { own, rollup, completed: own === "completed", detail: `${slug} is '${own}'` }
}

/**
 * Refuse a run whose plan-level dependencies are not completed. Each
 * dependency must live under docs/plans/ and be marked complete in both its
 * own STATUS.md and the roll-up board. Returns undefined when every
 * dependency is satisfied.
 */
async function planStatusError(
  root: string,
  slug: string,
  dependsOn: string[],
): Promise<string | undefined> {
  const blocking: string[] = []
  const missing: string[] = []
  const dependencies = await Promise.all(
    dependsOn.map(async (dep) => {
      const directory = await planDirectoryState(root, dep)
      if (directory !== "directory") {
        return { dep, directory, detail: undefined }
      }
      const assessment = await assessPlanCompletion(root, dep)
      return { dep, directory, detail: assessment.completed ? undefined : assessment.detail }
    }),
  )
  for (const { dep, directory, detail } of dependencies) {
    if (directory === "missing") {
      missing.push(dep)
    } else if (directory !== "directory") {
      blocking.push(
        `${dep}: plan directory at ${planRecordDir(dep)} is unreadable (${directory.unreadable})`,
      )
    } else if (detail !== undefined) {
      blocking.push(detail)
    }
  }
  if (missing.length === 0 && blocking.length === 0) {
    return undefined
  }
  return [
    `refused: plan '${slug}' depends on ${dependsOn.join(", ")} and cannot start yet`,
    ...missing.map((dep) => `- ${dep}: no plan directory at ${planRecordDir(dep)}`),
    ...blocking.map((detail) => `- ${detail}`),
  ].join("\n")
}

/**
 * Evidence that a plan waits only on dependencies that are readable, record-aligned
 * and not yet completed. Any missing, unreadable, misaligned or completed-but-
 * unaligned dependency returns undefined, so it stays a refusal.
 */
async function unfinishedDependencyEvidence(
  root: string,
  slug: string,
  dependsOn: string[],
): Promise<string | undefined> {
  if (dependsOn.length === 0) {
    return undefined
  }
  const states = await Promise.all(
    dependsOn.map(async (dep) => {
      if ((await planDirectoryState(root, dep)) !== "directory") {
        return null
      }
      return { dep, assessment: await assessPlanCompletion(root, dep) }
    }),
  )
  const known = states.flatMap((state) => (state === null ? [] : [state]))
  if (known.length !== dependsOn.length) {
    return undefined
  }
  const unfinished = known.filter((state) => !state.assessment.completed)
  if (unfinished.length === 0) {
    return undefined
  }
  if (
    unfinished.some(
      ({ assessment }) => assessment.own === undefined || assessment.own !== assessment.rollup,
    )
  ) {
    return undefined
  }
  const names = unfinished.map(({ dep }) => dep).join(", ")
  const details = unfinished.map(({ assessment }) => assessment.detail).join("; ")
  return `${slug} waits on ${names} (${details}); its feasibility proof runs when they complete`
}

/**
 * Whether a dependency's plan directory exists, without listing it. Only a
 * provably absent path, or a non-directory at that path, is missing; any other
 * stat failure (EACCES, EIO, ...) is reported by its error code, so an
 * unreadable plan is never mistaken for an absent one.
 */
async function planDirectoryState(
  root: string,
  dep: string,
): Promise<"directory" | "missing" | { unreadable: string }> {
  const path = planDirPath(root, dep)
  try {
    // One stat both classifies absence and checks the kind, leaving no window between two calls.
    return (await stat(path)).isDirectory() ? "directory" : "missing"
  } catch (error) {
    return isAbsentPathError(error) ? "missing" : { unreadable: errorCode(error) }
  }
}

export {
  documentLineEnding,
  ROLLUP_COMPLETE,
  factoryRunsSections,
  recordPlanRun,
  writeStatusMarker,
  readPlanStatusRecord,
  planStatusRecordFromText,
  readPlanStatusMarker,
  recordRollupRow,
  assessPlanCompletion,
  planStatusError,
  unfinishedDependencyEvidence,
}
export type { FactoryRunsSections, PlanStatusRecord, PlanStatusAssessment }
