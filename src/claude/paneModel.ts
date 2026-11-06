/**
 * The dashboard pane's model as the Claude Code mod draws it: a header, the run state, the
 * task tally of the live runs, then the run, planning, task, plan and event sections, each with its
 * rows, the text it shows when it has none, and a line naming the rows left out. The engine builds
 * the model from the dashboard data (dashboardPane.ts) and sends it as JSON through the host_command
 * bridge tool; this module only encodes, parses and bounds it, so the mod can load it inside
 * Claude's loader.
 */

import { SUMMARY_COMMAND_NAME } from "../commandText.ts"
import { parseJsonTextOrError } from "../jsonSpans.ts"
import { hasExactKeys, isNonNegativeSafeInteger, isPlainRecord } from "../record.ts"
import { TASK_STATUSES } from "../types.ts"
import { isAgentId } from "./roleWire.ts"

/** The id the pane opens under; the pane is the dashboard the /makina command opens. */
const PANE_ID = SUMMARY_COMMAND_NAME

/** The tab label the pane opens with. */
const PANE_TITLE = "Makina"

/** The argument the mod sends its internal request command to get the pane model; a typed /makina refuses it. */
const PANE_REQUEST_ARGUMENT = "--pane"

/** Most rows one text section shows; the rest are counted in the section's overflow line. */
const MAX_PANE_ROWS = 8

/** Most task rows the pane shows across every live run; the rest are counted in the task overflow line. */
const MAX_PANE_TASK_ROWS = 16

/**
 * Most characters one line of the pane keeps, the header and a task title included. The pane text is
 * well formed before it is encoded, so a lone surrogate cannot expand to six characters under JSON.
 */
const PANE_TEXT_CHARACTERS = 160

/** Most characters of a task row's short fields: its id, stage, model, clocks and token total. */
const PANE_FIELD_CHARACTERS = 32

/**
 * A task row's status: a canonical task status, `unknown` for a malformed packet's, or `stopped` for
 * a task a run stop interrupted, which stays resumable and never counts as failed.
 */
const PANE_TASK_STATUSES = [...TASK_STATUSES, "unknown", "stopped"] as const
type PaneTaskStatus = (typeof PANE_TASK_STATUSES)[number]

/** The scope of a card that belongs to the run, not to one of its tasks. */
const RUN_SCOPE = "run"

/** The run state the pane's header names. */
const PANE_RUN_STATES = ["idle", "running", "stopping", "error"] as const
type PaneRunState = (typeof PANE_RUN_STATES)[number]

/** One section of the pane: its rows, the text it shows with none, and the line that counts rows left out. */
interface PaneSection {
  readonly rows: readonly string[]
  readonly empty?: string
  readonly overflow?: string
}

/**
 * One task of a live run. `elapsed`, `stageElapsed` and `tokens` are already formatted by the engine;
 * `note` qualifies the stage or names a failure, and `model` is the model of the role working it.
 */
interface PaneTask {
  readonly status: PaneTaskStatus
  readonly id: string
  readonly title: string
  readonly stage?: string
  readonly elapsed?: string
  readonly stageElapsed?: string
  readonly tokens?: string
  readonly note?: string
  readonly model?: string
  /** The agent a press on the task's card opens. */
  readonly agentId?: string
  /** Set on a card of the run itself, its integration or repair, which no task count includes. */
  readonly scope?: typeof RUN_SCOPE
}

/** The task rows, running first, and the line that counts the tasks left out. */
interface PaneTaskSection {
  readonly rows: readonly PaneTask[]
  readonly overflow?: string
}

/** How many tasks of the live runs hold each status, counting every task, shown or not. */
type PaneTally = Readonly<Record<PaneTaskStatus, number>>

/**
 * The whole pane. `state` names what the header shows: `running` while a run may be live or planning
 * is under way, `stopping` once every live run was asked to stop, `error` when nothing is live and a
 * plan's run failed or cannot be read, else `idle`. `tally` drives the progress bar.
 */
interface PaneModel {
  readonly header: string
  readonly state: PaneRunState
  readonly tally: PaneTally
  readonly runs: PaneSection
  readonly planning: PaneSection
  readonly tasks: PaneTaskSection
  readonly plans: PaneSection
  readonly events: PaneSection
}

const MODEL_KEYS = [
  "header",
  "state",
  "tally",
  "runs",
  "planning",
  "tasks",
  "plans",
  "events",
] as const satisfies readonly (keyof PaneModel)[]
const TEXT_SECTIONS = ["runs", "planning", "plans", "events"] as const
const SECTION_KEYS: ReadonlySet<string> = new Set(["rows", "empty", "overflow"])
const TASK_SECTION_KEYS: ReadonlySet<string> = new Set(["rows", "overflow"])
const TASK_KEYS: ReadonlySet<string> = new Set([
  "status",
  "id",
  "title",
  "stage",
  "elapsed",
  "stageElapsed",
  "tokens",
  "note",
  "model",
  "agentId",
  "scope",
])

/** Whether a value is one line of pane text the model may carry. */
function isPaneText(value: unknown): value is string {
  return typeof value === "string" && value.length <= PANE_TEXT_CHARACTERS
}

/** Whether a value is absent or a short task field within its bound. */
function isOptionalField(value: unknown): value is string | undefined {
  return value === undefined || (typeof value === "string" && value.length <= PANE_FIELD_CHARACTERS)
}

/** Whether a value is absent or one line of pane text. */
function isOptionalText(value: unknown): value is string | undefined {
  return value === undefined || isPaneText(value)
}

/** Whether every own key of a record is one of `keys`, so a misspelled key is refused. */
function hasOnlyKeys(value: Record<string, unknown>, keys: ReadonlySet<string>): boolean {
  return Object.keys(value).every((key) => keys.has(key))
}

function isPaneTaskStatus(value: unknown): value is PaneTaskStatus {
  return PANE_TASK_STATUSES.some((status) => status === value)
}

function isPaneRunState(value: unknown): value is PaneRunState {
  return PANE_RUN_STATES.some((state) => state === value)
}

/** Encodes the model as the JSON text the bridge carries. */
function encodePaneModel(model: PaneModel): string {
  return JSON.stringify(model)
}

/** Parses one text section, or refuses it: rows are capped, every line is bounded and no key is unknown. */
function parseSection(value: unknown): PaneSection | undefined {
  if (!(isPlainRecord(value) && hasOnlyKeys(value, SECTION_KEYS))) {
    return undefined
  }
  const { rows, empty, overflow } = value
  if (!Array.isArray(rows) || rows.length > MAX_PANE_ROWS || !rows.every(isPaneText)) {
    return undefined
  }
  if (!(isOptionalText(empty) && isOptionalText(overflow))) {
    return undefined
  }
  return { rows, empty, overflow }
}

/** Parses one task row, or refuses it: a known status, bounded fields and no unknown key. */
function parseTask(value: unknown): PaneTask | undefined {
  if (!(isPlainRecord(value) && hasOnlyKeys(value, TASK_KEYS))) {
    return undefined
  }
  const { status, id, title, stage, elapsed, stageElapsed, tokens, note, model, agentId, scope } =
    value
  if (!isPaneTaskStatus(status) || typeof id !== "string" || id.length > PANE_FIELD_CHARACTERS) {
    return undefined
  }
  if (
    !(
      isPaneText(title) &&
      isOptionalText(note) &&
      isOptionalField(stage) &&
      isOptionalField(elapsed) &&
      isOptionalField(stageElapsed) &&
      isOptionalField(tokens) &&
      isOptionalField(model) &&
      (agentId === undefined || isAgentId(agentId)) &&
      (scope === undefined || scope === RUN_SCOPE)
    )
  ) {
    return undefined
  }
  return { status, id, title, stage, elapsed, stageElapsed, tokens, note, model, agentId, scope }
}

/** Parses the task section, or refuses it when any row is refused or there are too many. */
function parseTaskSection(value: unknown): PaneTaskSection | undefined {
  if (!(isPlainRecord(value) && hasOnlyKeys(value, TASK_SECTION_KEYS))) {
    return undefined
  }
  const { rows, overflow } = value
  if (!Array.isArray(rows) || rows.length > MAX_PANE_TASK_ROWS || !isOptionalText(overflow)) {
    return undefined
  }
  const tasks = rows.map(parseTask)
  if (!tasks.every((task) => task !== undefined)) {
    return undefined
  }
  return { rows: tasks, overflow }
}

/** Parses the tally: exactly one non-negative count per task status. */
function parseTally(value: unknown): PaneTally | undefined {
  if (!(isPlainRecord(value) && hasExactKeys(value, PANE_TASK_STATUSES))) {
    return undefined
  }
  if (!PANE_TASK_STATUSES.every((status) => isNonNegativeSafeInteger(value[status]))) {
    return undefined
  }
  return value as PaneTally
}

/** The four text sections of a parsed record, or undefined when any of them is refused. */
function parseTextSections(
  record: Record<string, unknown>,
): Record<(typeof TEXT_SECTIONS)[number], PaneSection> | undefined {
  const sections = TEXT_SECTIONS.map((key) => parseSection(record[key]))
  const [runs, planning, plans, events] = sections
  if (runs === undefined || planning === undefined || plans === undefined || events === undefined) {
    return undefined
  }
  return { runs, planning, plans, events }
}

/**
 * Parses the JSON the engine sent, or undefined when it is not a pane model. Any shape the mod does
 * not know, any key it does not expect, and any line over its bound is refused rather than drawn.
 */
function parsePaneModel(text: string): PaneModel | undefined {
  const parsed = parseJsonTextOrError(text)
  if (
    "error" in parsed ||
    !isPlainRecord(parsed.value) ||
    !hasExactKeys(parsed.value, MODEL_KEYS)
  ) {
    return undefined
  }
  const { header, state } = parsed.value
  const tally = parseTally(parsed.value.tally)
  const tasks = parseTaskSection(parsed.value.tasks)
  const sections = parseTextSections(parsed.value)
  if (
    !(isPaneText(header) && isPaneRunState(state)) ||
    tally === undefined ||
    tasks === undefined ||
    sections === undefined
  ) {
    return undefined
  }
  return { header, state, tally, tasks, ...sections }
}

export type {
  PaneModel,
  PaneRunState,
  PaneSection,
  PaneTally,
  PaneTask,
  PaneTaskSection,
  PaneTaskStatus,
}
export {
  encodePaneModel,
  MAX_PANE_ROWS,
  MAX_PANE_TASK_ROWS,
  PANE_FIELD_CHARACTERS,
  PANE_ID,
  PANE_REQUEST_ARGUMENT,
  PANE_TASK_STATUSES,
  PANE_TEXT_CHARACTERS,
  PANE_TITLE,
  parsePaneModel,
  RUN_SCOPE,
}
