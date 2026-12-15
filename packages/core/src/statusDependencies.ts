/** Plan dependency release: whether a plan's own STATUS.md and its roll-up row agree it is complete. */
import { stat } from "node:fs/promises"
import { errorCode } from "./errorMessage.ts"
import { isAbsentPathError } from "./fsPath.ts"
import {
  PLAN_DOCUMENT_READ_LIMIT,
  PLAN_ROLLUP_RECORD,
  PLAN_STATUS_DOCUMENT,
  planDirPath,
  planRecordDir,
} from "./planPaths.ts"
import { normalizePlanStatus } from "./planStatus.ts"
import { mapBounded } from "./sequential.ts"
import { type PlanStatusRecord, planStatusRecordProblem, readPlanStatusRecord } from "./status.ts"
import {
  ROLLUP_STATUS_CELL,
  type RollupBoard,
  type RollupRowLocation,
  readRollupBoard,
  readRollupRow,
  rollupCellStatus,
  rollupRowFromBoard,
} from "./statusRollup.ts"
import type { PlanStatus } from "./types.ts"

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
  let reading: string
  if (normalizePlanStatus(cell) === rollup) {
    reading = ""
  } else {
    reading = ` reads as '${rollup}'`
  }
  return `${slug} is unaligned: ${PLAN_STATUS_DOCUMENT} says '${own}' but the roll-up row status '${cell}'${reading}`
}

/**
 * The detail for a completion record that is absent, unreadable or unrecognized. It names every such record at
 * once, so fixing one never meets a second refusal for the other; an existing STATUS.md is never reported
 * missing, only its unrecognized status.
 */
function missingRecordsDetail(
  slug: string,
  record: PlanStatusRecord,
  location: RollupRowLocation,
): string {
  const absent: string[] = []
  if (record.kind === "absent") {
    absent.push(`${slug}/${PLAN_STATUS_DOCUMENT}`)
  }
  if (location.kind === "missing") {
    absent.push(PLAN_ROLLUP_RECORD)
  }
  const problems: string[] = []
  if (absent.length > 0) {
    problems.push(`${slug} has no completion record in ${absent.join(" and ")}`)
  }
  problems.push(
    ...[planStatusRecordProblem(slug, record)].filter((problem) => problem !== undefined),
  )
  if (location.kind === "unreadable") {
    problems.push(`${PLAN_ROLLUP_RECORD} is unreadable (${location.code})`)
  }
  return problems.join("; ")
}

/**
 * Assess whether a plan is complete: the plan's own STATUS.md and the
 * docs/plans/STATUS.md roll-up row must agree, and only then can a dependent
 * plan start. Unaligned records refuse the run rather than guessing.
 */
async function assessPlanCompletion(
  root: string,
  slug: string,
  board?: RollupBoard,
  preloadedRecord?: PlanStatusRecord,
): Promise<PlanStatusAssessment> {
  const dir = planDirPath(root, slug)
  let rollupLocation: Promise<RollupRowLocation>
  if (board === undefined) {
    rollupLocation = readRollupRow(root, slug)
  } else {
    rollupLocation = Promise.resolve(rollupRowFromBoard(board, slug))
  }
  const [record, location] = await Promise.all([
    preloadedRecord ?? readPlanStatusRecord(dir),
    rollupLocation,
  ])
  let own: "failed" | "todo" | "in_progress" | "completed" | undefined
  if (record.kind === "status") {
    own = record.status
  }
  if (location.kind === "ambiguous") {
    return {
      own,
      completed: false,
      detail: `${slug} has ${location.rows} ambiguous rows in ${PLAN_ROLLUP_RECORD}`,
    }
  }
  let cell = ""
  let rollup: "failed" | "todo" | "in_progress" | "completed" | undefined
  if (location.kind === "row") {
    cell = location.cells[ROLLUP_STATUS_CELL].trim()
    rollup = rollupCellStatus(cell)
  }
  if (own === undefined || rollup === undefined) {
    return { own, rollup, completed: false, detail: missingRecordsDetail(slug, record, location) }
  }
  if (own !== rollup) {
    return { own, rollup, completed: false, detail: unalignedDetail(slug, own, cell, rollup) }
  }
  return { own, rollup, completed: own === "completed", detail: `${slug} is '${own}'` }
}

/** Where one dependency of a plan stands; every state but `complete` carries the line that says why it blocks. */
type PlanDependencyState =
  | { readonly dep: string; readonly state: "complete" }
  | {
      readonly dep: string
      readonly state: "waiting" | "missing" | "unreadable"
      readonly detail: string
    }

function cachedStatusRecord(
  root: string,
  slug: string,
  cache: Map<string, Promise<PlanStatusRecord>> | undefined,
): Promise<PlanStatusRecord> {
  const existing = cache?.get(slug)
  if (existing !== undefined) {
    return existing
  }
  const read = readPlanStatusRecord(planDirPath(root, slug))
  cache?.set(slug, read)
  return read
}

/**
 * Where each dependency of a plan stands, in the order `dependsOn` names them: complete when it lives
 * under docs/plans/ and is marked complete in both its own STATUS.md and the roll-up board, else the
 * line that says what is missing, unreadable or still to do.
 */
async function planDependencyStates(
  root: string,
  dependsOn: readonly string[],
  board?: RollupBoard,
  statusRecords?: Map<string, Promise<PlanStatusRecord>>,
): Promise<PlanDependencyState[]> {
  if (dependsOn.length === 0) {
    return []
  }
  const resolvedBoard = board ?? (await readRollupBoard(root))
  return await mapBounded(
    dependsOn,
    PLAN_DOCUMENT_READ_LIMIT,
    async (dep): Promise<PlanDependencyState> => {
      const directory = await planDirectoryState(root, dep)
      if (directory === "missing") {
        return {
          dep,
          state: "missing",
          detail: `${dep}: no plan directory at ${planRecordDir(dep)}`,
        }
      }
      if (directory !== "directory") {
        return {
          dep,
          state: "unreadable",
          detail: `${dep}: plan directory at ${planRecordDir(dep)} is unreadable (${directory.unreadable})`,
        }
      }
      const statusRecord = await cachedStatusRecord(root, dep, statusRecords)
      const assessment = await assessPlanCompletion(root, dep, resolvedBoard, statusRecord)
      if (assessment.completed) {
        return { dep, state: "complete" }
      }
      return { dep, state: "waiting", detail: assessment.detail }
    },
  )
}

/** The blocking lines of `states`, missing plan directories first. */
function blockersOf(states: readonly PlanDependencyState[]): string[] {
  const blocking = states.filter((entry) => entry.state !== "complete")
  return [
    ...blocking.filter((entry) => entry.state === "missing"),
    ...blocking.filter((entry) => entry.state !== "missing"),
  ].map((entry) => entry.detail)
}

/**
 * Why a plan's dependencies do not yet let it start, one line per blocking dependency, missing plan
 * directories first; empty when every dependency lives under docs/plans/ and is marked complete in
 * both its own STATUS.md and the roll-up board.
 */
async function planDependencyBlockers(
  root: string,
  dependsOn: readonly string[],
): Promise<string[]> {
  return blockersOf(await planDependencyStates(root, dependsOn))
}

/**
 * Refuse a run whose plan-level dependencies are not completed, naming each
 * {@link planDependencyBlockers} line. Returns undefined when every dependency
 * is satisfied.
 */
async function planStatusError(
  root: string,
  slug: string,
  dependsOn: string[],
): Promise<string | undefined> {
  const blockers = await planDependencyBlockers(root, dependsOn)
  if (blockers.length === 0) {
    return undefined
  }
  return [
    `refused: plan '${slug}' depends on ${dependsOn.join(", ")} and cannot start yet`,
    ...blockers.map((detail) => `- ${detail}`),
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
  const board = await readRollupBoard(root)
  const states = await Promise.all(
    dependsOn.map(async (dep) => {
      if ((await planDirectoryState(root, dep)) !== "directory") {
        return null
      }
      return { dep, assessment: await assessPlanCompletion(root, dep, board) }
    }),
  )
  const known = states.flatMap((state) => {
    if (state === null) {
      return []
    }
    return [state]
  })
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
    if ((await stat(path)).isDirectory()) {
      return "directory"
    }
    return "missing"
  } catch (error) {
    if (isAbsentPathError(error)) {
      return "missing"
    }
    return { unreadable: errorCode(error) }
  }
}

export type { PlanDependencyState, PlanStatusAssessment }
export {
  assessPlanCompletion,
  blockersOf,
  planDependencyBlockers,
  planDependencyStates,
  planStatusError,
  unfinishedDependencyEvidence,
}
