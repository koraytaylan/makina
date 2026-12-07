/**
 * The dashboard pane's model as the Claude Code mod draws it: a header, the run state, the
 * task tally of the live runs, then the planning, task, work and event sections, each with its rows and a
 * line naming the rows left out, and the index of every plan. The engine builds the model from the
 * dashboard data (dashboardPane.ts) and sends it as JSON through the host_command bridge tool; this
 * module only encodes, parses and bounds it, so the mod can load it inside Claude's loader. A plan
 * list has no row cap but one reply does, so the model's own reply carries only the plan index, and
 * the mod reads the rows in pages (panePlanModel.ts) named by the index's digest.
 */

import { SUMMARY_COMMAND_NAME } from "../../core/src/commandText.ts"
import { parseJsonTextOrError } from "../../core/src/jsonSpans.ts"
import { hasExactKeys, isNonNegativeSafeInteger, isPlainRecord } from "../../core/src/record.ts"
import { RUN_TASK_STATUSES, type RunTaskStatus } from "../../core/src/runTaskView.ts"
import {
  hasOnlyKeys,
  isOptionalField,
  isOptionalText,
  isPaneText,
  PANE_FIELD_CHARACTERS,
} from "./paneFields.ts"
import { type PaneLogLine, parseLog } from "./paneLog.ts"
import { type PanePlanIndex, parsePlanIndex } from "./panePlanModel.ts"
import { type PaneWorkSection, parseWorkSection } from "./paneWorkModel.ts"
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
 * A task row's status: a canonical task status, `unknown` for a malformed packet's, or `stopped` for
 * a task a run stop interrupted, which stays resumable and never counts as failed. The shared run
 * view names the same statuses, so both hosts read a task the same way.
 */
const PANE_TASK_STATUSES = RUN_TASK_STATUSES
type PaneTaskStatus = RunTaskStatus

/** The scope of a card that belongs to the run, not to one of its tasks. */
const RUN_SCOPE = "run"

/** The run state the pane's header names. */
const PANE_RUN_STATES = ["idle", "running", "stopping", "error"] as const
type PaneRunState = (typeof PANE_RUN_STATES)[number]

/** One section of the pane: its rows and the line that counts rows left out. */
interface PaneSection {
  readonly rows: readonly string[]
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
  /** The plan the task belongs to, present when its plan slug and id are whole: a press on the task opens its log by both. */
  readonly plan?: string
  /**
   * The plan whose run a press on a failed task's retry button names, present only on a failed task
   * whose plan slug and id are whole, since a cut one names nothing a command could find.
   */
  readonly retryPlan?: string
  /** The newest lines of the task's log, oldest first, at most {@link MAX_CARD_LOG_LINES}. */
  readonly log?: readonly PaneLogLine[]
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
  readonly planning: PaneSection
  readonly phases: PaneSection
  readonly tasks: PaneTaskSection
  readonly plans: PanePlanIndex
  readonly work: PaneWorkSection
  readonly events: PaneSection
}

const MODEL_KEYS = [
  "header",
  "state",
  "tally",
  "planning",
  "phases",
  "tasks",
  "plans",
  "work",
  "events",
] as const satisfies readonly (keyof PaneModel)[]
const SECTION_KEYS: ReadonlySet<string> = new Set(["rows", "overflow"])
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
  "log",
  "scope",
  "retryPlan",
  "plan",
])

function isPaneTaskStatus(value: unknown): value is PaneTaskStatus {
  return PANE_TASK_STATUSES.some((status) => status === value)
}

function isPaneRunState(value: unknown): value is PaneRunState {
  return PANE_RUN_STATES.some((state) => state === value)
}

/** Encodes the model as the JSON text the bridge carries, without its plan rows, which travel in pages. */
function encodePaneModel(model: PaneModel): string {
  return JSON.stringify({ ...model, plans: { ...model.plans, rows: [] } })
}

/** Parses one text section, or refuses it: rows are capped, every line is bounded and no key is unknown. */
function parseSection(value: unknown): PaneSection | undefined {
  if (!(isPlainRecord(value) && hasOnlyKeys(value, SECTION_KEYS))) {
    return undefined
  }
  const { rows, overflow } = value
  if (!Array.isArray(rows) || rows.length > MAX_PANE_ROWS || !rows.every(isPaneText)) {
    return undefined
  }
  if (!isOptionalText(overflow)) {
    return undefined
  }
  return { rows, overflow }
}

/** Whether a task row's optional and text fields are each whole: bounded text, known values and a card log that parses. */
function taskFieldsWhole(
  fields: Record<string, unknown>,
  status: PaneTaskStatus,
): fields is Record<string, unknown> & Omit<PaneTask, "status" | "id" | "log"> {
  const { title, note, agentId, scope, retryPlan, plan, log } = fields
  const shortFields = ["stage", "elapsed", "stageElapsed", "tokens", "model"]
  return (
    isPaneText(title) &&
    isOptionalText(note) &&
    shortFields.every((key) => isOptionalField(fields[key])) &&
    (agentId === undefined || isAgentId(agentId)) &&
    (scope === undefined || scope === RUN_SCOPE) &&
    (retryPlan === undefined || (status === "failed" && isPaneText(retryPlan))) &&
    (plan === undefined || isPaneText(plan)) &&
    (log === undefined || parseLog(log) !== undefined)
  )
}

/** Parses one task row, or refuses it: a known status, bounded fields and no unknown key. */
function parseTask(value: unknown): PaneTask | undefined {
  if (!(isPlainRecord(value) && hasOnlyKeys(value, TASK_KEYS))) {
    return undefined
  }
  const { status, id } = value
  if (!isPaneTaskStatus(status) || typeof id !== "string" || id.length > PANE_FIELD_CHARACTERS) {
    return undefined
  }
  if (!taskFieldsWhole(value, status)) {
    return undefined
  }
  const {
    title,
    note,
    stage,
    elapsed,
    stageElapsed,
    tokens,
    model,
    agentId,
    scope,
    retryPlan,
    plan,
    log,
  } = value
  return {
    status,
    id,
    title,
    stage,
    elapsed,
    stageElapsed,
    tokens,
    note,
    model,
    agentId,
    scope,
    retryPlan,
    plan,
    ...(log !== undefined && { log: parseLog(log) }),
  }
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
  const planning = parseSection(parsed.value.planning)
  const phases = parseSection(parsed.value.phases)
  const plans = parsePlanIndex(parsed.value.plans)
  const work = parseWorkSection(parsed.value.work)
  const events = parseSection(parsed.value.events)
  if (
    !(isPaneText(header) && isPaneRunState(state)) ||
    tally === undefined ||
    tasks === undefined ||
    planning === undefined ||
    phases === undefined ||
    plans === undefined ||
    work === undefined ||
    events === undefined
  ) {
    return undefined
  }
  return { header, state, tally, tasks, planning, phases, plans, work, events }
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
  PANE_ID,
  PANE_REQUEST_ARGUMENT,
  PANE_TASK_STATUSES,
  PANE_TITLE,
  parsePaneModel,
  RUN_SCOPE,
}
