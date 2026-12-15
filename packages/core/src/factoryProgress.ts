import { readdir, stat } from "node:fs/promises"
import { join } from "node:path"
import { CHECKPOINT_FILE, factoryDir, factoryStateSlugs, loadCheckpoint } from "./checkpoint.ts"
import type { Checkpoint } from "./checkpointTypes.ts"
import { compareCodeUnits } from "./compare.ts"
import {
  executionMayBeLive,
  LIVE_RUN_STATES,
  observeRunState,
  runElapsedMs,
  runReason,
  taskCompletionCounts,
} from "./dashboardRun.ts"
import { readPlanTasks } from "./dashboardTasks.ts"
import {
  type ObservedRunState,
  RUN_STATE_LABELS,
  type RunState,
  type TaskCompletionCounts,
} from "./dashboardTypes.ts"
import { errorMessage } from "./errorMessage.ts"
import { unlessMissing } from "./fsPath.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { TASK_PACKETS_DIRECTORY } from "./planPaths.ts"
import { type FactoryActivity, factoryActivityPath, readFactoryActivity } from "./progress.ts"
import { runTokens } from "./runTokens.ts"
import { mapBounded } from "./sequential.ts"
import type { TokenTotals } from "./tokenUsage.ts"

/** Tasks read from one plan's packets, as the dashboard reads them. */
type PlanTasksRead = Awaited<ReturnType<typeof readPlanTasks>>

/**
 * What one poll last read for a session, keyed by the identity of every checkpoint file it was
 * read from. Liveness probes are never memoized, so the phase is always judged anew.
 */
interface ProgressMemo {
  readonly stateIdentity: string | undefined
  /** This session's newest run: shown when no run of the checkout is live. */
  readonly own: Checkpoint | undefined
  /** Every readable run, this session's newest first, then the others newest first. */
  readonly candidates: readonly Checkpoint[]
  tasks?: { planDir: string; identity: string; read: PlanTasksRead }
  activity?: { identity: string; value: FactoryActivity | undefined }
}

/** Identity of a file that does not exist; a missing checkpoint or activity file is a stable state too. */
const ABSENT_IDENTITY = "absent"
/** Joins the fields of a file identity; a path or slug never contains it. */
const IDENTITY_SEPARATOR = ":"
/** Joins one slug's identity to the rest of the checkpoint state identity. */
const STATE_ENTRY_SEPARATOR = "\n"
/** Joins a checkout root and a session id into one memo key; NUL cannot appear in a path. */
const MEMO_KEY_SEPARATOR = "\0"
/** Most sessions' memos one process keeps; the oldest is forgotten first. */
const MAX_PROGRESS_MEMOS = 32
/** Registry name of the per-session memos, so a reloaded module keeps its memos. */
const PROGRESS_MEMO_REGISTRY_NAME = "factoryProgressMemos"

/**
 * Identity of one file's current bytes: a rewrite changes its inode, size or times, so equal
 * identities mean equal content. Undefined when the file cannot be stat-ed, which disables the memo
 * for that read rather than trusting it; the read itself then reports the failure.
 */
async function fileIdentity(path: string): Promise<string | undefined> {
  try {
    const info = await unlessMissing(stat(path, { bigint: true }))
    if (info === undefined) {
      return ABSENT_IDENTITY
    }
    return [info.ino, info.size, info.mtimeNs, info.ctimeNs].join(IDENTITY_SEPARATOR)
  } catch {
    return undefined
  }
}

/** One identity joined from named files, in the order given, or undefined when any file's identity is unknown. */
async function joinedIdentities(
  files: readonly { readonly name: string; readonly path: string }[],
): Promise<string | undefined> {
  const parts = await Promise.all(
    files.map(async ({ name, path }) => {
      const identity = await fileIdentity(path)
      if (identity === undefined) {
        return
      }
      return `${name}${IDENTITY_SEPARATOR}${identity}`
    }),
  )
  if (parts.includes(undefined)) {
    return undefined
  }
  return parts.join(STATE_ENTRY_SEPARATOR)
}

/** Identity of every checkpoint file of the checkout, in slug order, or undefined when one is unknown. */
function checkpointsIdentity(root: string, slugs: readonly string[]): Promise<string | undefined> {
  return joinedIdentities(
    slugs.map((slug) => ({ name: slug, path: join(factoryDir(root), slug, CHECKPOINT_FILE) })),
  )
}

/** Identity of a plan's task packet directory and every entry in it, or undefined when it cannot be listed. */
async function tasksIdentity(planDir: string): Promise<string | undefined> {
  const tasksDir = join(planDir, TASK_PACKETS_DIRECTORY)
  try {
    const names = await unlessMissing(readdir(tasksDir), [] as string[])
    return await joinedIdentities(
      names.toSorted(compareCodeUnits).map((name) => ({ name, path: join(tasksDir, name) })),
    )
  } catch {
    return undefined
  }
}

/**
 * The checkout's readable runs, this session's newest first and then the others newest first.
 * Every checkpoint is read, and an unreadable one rejects the whole read: its owner is unknown, so
 * an older run must never be shown in its place.
 */
async function selectCheckpoints(
  root: string,
  slugs: readonly string[],
  sessionId: string,
): Promise<Pick<ProgressMemo, "own" | "candidates">> {
  const checkpoints = await Promise.all(slugs.map((slug) => loadCheckpoint(root, slug)))
  const newestFirst = checkpoints
    .filter((value): value is Checkpoint => value !== undefined)
    .sort(
      (left, right) =>
        right.startedAt - left.startedAt ||
        right.updatedAt - left.updatedAt ||
        compareCodeUnits(right.slug, left.slug),
    )
  const own = newestFirst.filter((checkpoint) => checkpoint.invokingSessionID === sessionId)
  const others = newestFirst.filter((checkpoint) => checkpoint.invokingSessionID !== sessionId)
  return { own: own[0], candidates: [...own, ...others] }
}

/** Concurrent checkpoint liveness probes per progress poll. */
const CHECKPOINT_LIVENESS_CONCURRENCY = 8

/**
 * The run the footer shows: the first live run of the checkout in candidate order, so this
 * session's own live run leads, and this session's newest run only when none is live. Liveness is
 * judged as the dashboard judges it, so the footer and the run panel name the same run.
 */
async function selectRun(
  root: string,
  memo: ProgressMemo,
): Promise<{ checkpoint: Checkpoint; observed: ObservedRunState } | undefined> {
  const checked = await mapBounded(
    memo.candidates,
    CHECKPOINT_LIVENESS_CONCURRENCY,
    async (checkpoint) => ({
      checkpoint,
      observed: await observeRunState(root, checkpoint.slug, checkpoint),
    }),
  )
  const live = checked.find(({ observed }) => executionMayBeLive(RUN_STATE_LABELS[observed.state]))
  if (live !== undefined) {
    return live
  }
  if (memo.own === undefined) {
    return undefined
  }
  return checked.find(({ checkpoint }) => checkpoint === memo.own)
}

/** The session's memos of this process, keyed by checkout and session. */
function progressMemos(): Map<string, ProgressMemo> {
  return reloadSafeRegistry(PROGRESS_MEMO_REGISTRY_NAME, () => new Map<string, ProgressMemo>())
}

/**
 * The plan's tasks, read again only when its packet identity changed. The identity is taken before
 * the read, so a write that lands during it is picked up by the next poll.
 */
async function memoizedTasks(memo: ProgressMemo, planDir: string): Promise<PlanTasksRead> {
  const identity = await tasksIdentity(planDir)
  if (
    identity !== undefined &&
    memo.tasks?.planDir === planDir &&
    memo.tasks.identity === identity
  ) {
    return memo.tasks.read
  }
  const read = await readPlanTasks(planDir)
  if (identity !== undefined) {
    memo.tasks = { planDir, identity, read }
  }
  return read
}

/** The run's activity snapshot, read again only when its file identity changed. */
async function memoizedActivity(
  memo: ProgressMemo,
  root: string,
  slug: string,
): Promise<FactoryActivity | undefined> {
  const identity = await fileIdentity(factoryActivityPath(root, slug))
  if (identity !== undefined && memo.activity?.identity === identity) {
    return memo.activity.value
  }
  const value = await readFactoryActivity(root, slug)
  if (identity !== undefined) {
    memo.activity = { identity, value }
  }
  return value
}

/** The run the footer shows: the checkout's live run, else this session's latest run, in any state. */
export interface FactoryProgressSnapshot extends TaskCompletionCounts {
  slug: string
  phase: RunState
  /** Last stop or failure cause, the request a run in review awaits, or why the run lock could not be verified. */
  reason?: string
  /**
   * Why plan documents or packets could not be read, in any phase: the counts
   * then come from a partly unreadable record, which must never look healthy.
   */
  readError?: string
  /** Current host-only work, when a live run is doing something observable. */
  activity?: FactoryActivity
  /** Wall-clock time since the run first started, frozen at its last save once it is no longer live. */
  elapsedMs?: number
  /** Tokens the run's roles have spent, once any turn reported usage. */
  tokens?: TokenTotals
}

/**
 * Select the run the footer shows: the checkout's first live run (this session's own leads), else
 * this session's newest run, and verify local run liveness. Tasks are read tolerantly for display,
 * so a plan that stops validating mid-run still reports progress instead of hiding the footer. A
 * checkpoint that cannot be read rejects the read, since only a missing one is absent. A live
 * run's activity snapshot that cannot be read keeps the run shown without its activity and names
 * the cause in `readError`, beside the packets' own. A poll re-reads checkpoints, packets and
 * activity only when their file identities change; the run lock and stop markers are probed on
 * every poll.
 */
export async function loadFactoryProgress(
  root: string,
  sessionId: string,
): Promise<FactoryProgressSnapshot | undefined> {
  const slugs = await factoryStateSlugs(root)
  const stateIdentity = await checkpointsIdentity(root, slugs)
  const memos = progressMemos()
  const key = `${root}${MEMO_KEY_SEPARATOR}${sessionId}`
  let memo = memos.get(key)
  if (memo === undefined || stateIdentity === undefined || memo.stateIdentity !== stateIdentity) {
    memo = { stateIdentity, ...(await selectCheckpoints(root, slugs, sessionId)) }
    memos.delete(key)
    memos.set(key, memo)
    const [oldest] = memos.keys()
    if (memos.size > MAX_PROGRESS_MEMOS && oldest !== undefined) {
      memos.delete(oldest)
    }
  }
  const selected = await selectRun(root, memo)
  if (!selected) {
    return undefined
  }
  const { checkpoint, observed } = selected
  const tasksRead = await memoizedTasks(memo, join(root, checkpoint.planDir))
  const { tasks } = tasksRead
  let { readError } = tasksRead
  const phase = observed.state
  let activity: FactoryActivity | undefined
  if (LIVE_RUN_STATES.has(phase)) {
    try {
      activity = await memoizedActivity(memo, root, checkpoint.slug)
    } catch (error) {
      readError = [readError, errorMessage(error)].filter((cause) => cause !== undefined).join("; ")
    }
  }
  // An unreadable packet is never silent, but it is reported on its own rather than
  // folded into the run cause, so a live run never resurfaces a stale stop reason.
  const reason = runReason(observed.lockError, checkpoint)
  const tokens = runTokens(checkpoint)
  let liveEndedAt = checkpoint.updatedAt
  if (LIVE_RUN_STATES.has(phase)) {
    liveEndedAt = Date.now()
  }
  return {
    ...taskCompletionCounts(tasks, checkpoint.tasks),
    slug: checkpoint.slug,
    phase,
    ...(reason !== undefined && { reason }),
    ...(readError !== undefined && { readError }),
    ...(activity && { activity }),
    elapsedMs: runElapsedMs(checkpoint, liveEndedAt),
    ...(tokens && { tokens }),
  }
}

/** Render a fixed-width bar and counts, clamping completion to the non-negative total. */
export function renderProgress(progress: TaskCompletionCounts, width = 10): string {
  const total = Math.max(0, progress.total)
  const completed = Math.min(total, Math.max(0, progress.completed))
  let filled = 0
  if (total > 0) {
    filled = Math.floor((completed / total) * width)
  }
  return `${"█".repeat(filled)}${"░".repeat(width - filled)} ${completed}/${total}`
}
