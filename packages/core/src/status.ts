/** A plan's own STATUS.md record: its factory runs section, run notes, status marker and status reading. */
import { homedir } from "node:os"
import { errorCode } from "./errorMessage.ts"
import { readBoundedStateFile } from "./fsBoundedRead.ts"
import { isAbsentPathError, writeFileKeepingMode } from "./fsPath.ts"
import {
  completeStatusPattern,
  factoryRunsHeadingPattern,
  planStatusBulletPattern,
  planTitlePattern,
  sectionHeadingPattern,
  timestampMillisecondsPattern,
  trailingLineBreaksPattern,
  trailingPeriodPattern,
} from "./patterns.ts"
import { frontmatterFailure, readFrontmatter, withFrontmatterBlock } from "./planFrontmatter.ts"
import { PLAN_STATUS_DOCUMENT, planStatusPath } from "./planPaths.ts"
import { normalizePlanStatus } from "./planStatus.ts"
import type { PlanStatus, TaskStatus } from "./types.ts"

/** Byte limit for an individual plan document. */
const MAX_PLAN_RECORD_BYTES = 1_048_576
const STATUS_TOO_LARGE = `${PLAN_STATUS_DOCUMENT} exceeds ${MAX_PLAN_RECORD_BYTES} bytes`

function stamp(): string {
  return new Date().toISOString().replace("T", " ").replace(timestampMillisecondsPattern, "Z")
}

/**
 * A document's line ending: CRLF when it uses any, else LF, so a host write
 * never mixes bare LF lines into a CRLF record.
 */
function documentLineEnding(text: string): "\r\n" | "\n" {
  if (text.includes("\r\n")) {
    return "\r\n"
  }
  return "\n"
}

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
    if (document === undefined) {
      return undefined
    }
    return { meta: document.meta }
  } catch (error) {
    return { invalid: frontmatterFailure(error) }
  }
}

/**
 * Read a record file, `undefined` only when the path is provably absent
 * (ENOENT/ENOTDIR); any other failure (EACCES, EISDIR, EIO, ...) yields its
 * code, so an unreadable record is never reported as a missing one. A record
 * is a regular file within its byte limit: a symbolic link
 * is not followed and a FIFO is not waited on, each a failure with its code.
 */
async function readRecordText(
  path: string,
  maxBytes = MAX_PLAN_RECORD_BYTES,
): Promise<string | undefined | { unreadable: string }> {
  try {
    return await readBoundedStateFile(path, maxBytes)
  } catch (error) {
    if (isAbsentPathError(error)) {
      return undefined
    }
    return { unreadable: errorCode(error) }
  }
}

/**
 * Read a record a writer is about to update, `fallback` only when the path is
 * provably absent (ENOENT/ENOTDIR, the same policy as `readRecordText`).
 * @throws {Error} Any other failure of that read, naming the record and the
 *   failure's code, so a writer never overwrites a record it could not read
 *   and never writes through a symbolic link.
 */
async function readRecordOr<T>(
  path: string,
  fallback: T,
  maxBytes = MAX_PLAN_RECORD_BYTES,
): Promise<string | T> {
  try {
    return (await readBoundedStateFile(path, maxBytes)) ?? fallback
  } catch (error) {
    if (isAbsentPathError(error)) {
      return fallback
    }
    throw new Error(`${path} is unreadable (${errorCode(error)})`, { cause: error })
  }
}

/** Refuse a completion update that the next reader could not load. */
async function writeRecord(
  path: string,
  text: string,
  maxBytes = MAX_PLAN_RECORD_BYTES,
): Promise<void> {
  const size = Buffer.byteLength(text)
  if (size > maxBytes) {
    throw new Error(
      `Updating ${path} would exceed the ${maxBytes}-byte limit (${size} bytes). The file is unchanged. Shorten the record without removing completion history and retry.`,
    )
  }
  await writeFileKeepingMode(path, text)
}

/** The published plan title displayed by the dashboard, or its slug for an older record. */
function planTitleFromStatus(text: string, slug: string): string {
  return text.match(planTitlePattern)?.[1]?.trim() || slug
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
  let runs = rest
  let after = ""
  if (next !== -1) {
    runs = rest.slice(0, next)
    after = rest.slice(next)
  }
  return {
    before: text.slice(0, match.index),
    heading: match[0],
    runs,
    after,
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
    let choice: string
    if (sections.after === "") {
      choice = ""
    } else {
      choice = `${eol}${sections.after}`
    }
    text = `${sections.before}${sections.heading}${runs}${choice}`
  }
  await writeRecord(path, text)
}

/** Set Markdown frontmatter status, adding the block when absent; missing files are left untouched. */
async function writeStatusMarker(path: string, status: PlanStatus | TaskStatus): Promise<void> {
  const text = await readRecordOr(path, undefined)
  if (text === undefined) {
    return
  }
  await writeRecord(path, withFrontmatterBlock(text, { status }, documentLineEnding(text)))
}

/**
 * What a plan's own STATUS.md records: no file, a file that cannot be read
 * (`code` is its errno code, or the code of the bounded read's refusal), a
 * file whose status is empty, missing or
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
  let choice2: string
  if (typeof value === "string") {
    choice2 = value
  } else {
    choice2 = JSON.stringify(value)
  }
  const raw = choice2.trim()
  if (raw === "") {
    return undefined
  }
  return raw
}

/** Classify a raw status value, failing closed to `unrecognized`. */
function statusRecord(raw: string | undefined, status: PlanStatus | undefined): PlanStatusRecord {
  if (status === undefined) {
    return { kind: "unrecognized", raw }
  }
  return { kind: "status", status }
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
  let choice3: "todo" | "in_progress" | "failed" | "completed" | undefined
  if (completeStatusPattern.test(raw)) {
    choice3 = "completed"
  } else {
    choice3 = normalizePlanStatus(raw)
  }
  return statusRecord(raw, choice3)
}

/** Read STATUS.md status, `undefined` when the record is absent, unreadable or its status is unrecognized. */
async function readPlanStatusMarker(planDir: string): Promise<PlanStatus | undefined> {
  const record = await readPlanStatusRecord(planDir)
  if (record.kind === "status") {
    return record.status
  }
  return undefined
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
  if (record.raw === undefined) {
    return `${slug}/${PLAN_STATUS_DOCUMENT} has no status`
  }
  return `${slug}/${PLAN_STATUS_DOCUMENT} status '${record.raw}' is not a recognized plan status`
}

export type { FactoryRunsSections, PlanStatusRecord }
export {
  documentLineEnding,
  factoryRunsSections,
  MAX_PLAN_RECORD_BYTES,
  planStatusRecordFromText,
  planStatusRecordProblem,
  planTitleFromStatus,
  readPlanStatusMarker,
  readPlanStatusRecord,
  readRecordOr,
  readRecordText,
  recordPlanRun,
  STATUS_TOO_LARGE,
  writeRecord,
  writeStatusMarker,
}
