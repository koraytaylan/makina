import { readdir, stat } from "node:fs/promises"
import { join } from "node:path"
import { factoryStateSlugs } from "./checkpoint.ts"
import type { Checkpoint } from "./checkpointTypes.ts"
import { compareCodeUnits } from "./compare.ts"
import { type CheckpointPoll, readCachedCheckpoint } from "./dashboardFiles.ts"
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
import { boundedTtlCache, reloadSafeRegistry } from "./hostRegistry.ts"
import { TASK_PACKETS_DIRECTORY } from "./planPaths.ts"
import { type FactoryActivity, factoryActivityPath, readFactoryActivity } from "./progress.ts"
import { runTokens } from "./runTokens.ts"
import { mapBounded } from "./sequential.ts"
import type { TokenTotals } from "./tokenUsage.ts"

/** Tasks read from one plan's packets, as the dashboard reads them. */
type PlanTasksRead = Awaited<ReturnType<typeof readPlanTasks>>

/** Last successful reads for one session. Liveness is always judged anew. */
interface ProgressMemo {
  tasks?: { planDir: string; identity: string; read: PlanTasksRead }
  activity?: { slug: string; identity: string; value: FactoryActivity | undefined }
}

interface ProgressRun {
  readonly checkpoint: Checkpoint
  readonly observed: ObservedRunState
  readonly live: boolean
  readonly own: boolean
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

/** A poll shares the latest stable checkpoint reads across sessions in one checkout. */
const CHECKPOINTS_BY_ROOT = boundedTtlCache<CheckpointPoll["current"]>(
  "progress.checkpoints",
  MAX_PROGRESS_MEMOS,
  0,
)
const CHECKPOINT_READ_LIMIT = 32

function preferred(left: ProgressRun, right: ProgressRun): boolean {
  return (
    (Number(left.live) - Number(right.live) ||
      Number(left.own) - Number(right.own) ||
      left.checkpoint.startedAt - right.checkpoint.startedAt ||
      left.checkpoint.updatedAt - right.checkpoint.updatedAt ||
      compareCodeUnits(left.checkpoint.slug, right.checkpoint.slug)) > 0
  )
}

/**
 * Read every checkpoint so an unreadable one always rejects the poll. Prefer a live run,
 * then this session's own run, then the newest. No other session's settled run is shown.
 */
async function selectRun(root: string, sessionId: string): Promise<ProgressRun | undefined> {
  const slugs = await factoryStateSlugs(root)
  const poll: CheckpointPoll = { previous: CHECKPOINTS_BY_ROOT.get(root), current: new Map() }
  const runs = await mapBounded(slugs, CHECKPOINT_READ_LIMIT, async (slug) => {
    const checkpoint = await readCachedCheckpoint(root, slug, poll)
    if (!checkpoint) {
      return
    }
    const observed = await observeRunState(root, slug, checkpoint)
    const own = checkpoint.invokingSessionID === sessionId
    const live = executionMayBeLive(RUN_STATE_LABELS[observed.state])
    if (live || own) {
      return { checkpoint, observed, live, own }
    }
  })
  CHECKPOINTS_BY_ROOT.set(root, poll.current)
  let best: ProgressRun | undefined
  for (const run of runs) {
    if (run && (!best || preferred(run, best))) {
      best = run
    }
  }
  return best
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
  if (
    identity !== undefined &&
    memo.activity?.slug === slug &&
    memo.activity.identity === identity
  ) {
    return memo.activity.value
  }
  const value = await readFactoryActivity(root, slug)
  if (identity !== undefined) {
    memo.activity = { slug, identity, value }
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
 * the cause in `readError`, beside the packets' own. A poll reuses unchanged, stable checkpoints,
 * packets and activity independently. Lock-free listings are revalidated by directory signature,
 * and existing locks and their stop markers are probed on every poll.
 */
export async function loadFactoryProgress(
  root: string,
  sessionId: string,
): Promise<FactoryProgressSnapshot | undefined> {
  const selected = await selectRun(root, sessionId)
  if (!selected) {
    return undefined
  }
  const memos = progressMemos()
  const key = `${root}${MEMO_KEY_SEPARATOR}${sessionId}`
  let memo = memos.get(key)
  if (memo === undefined) {
    memo = {}
    memos.set(key, memo)
    const [oldest] = memos.keys()
    if (memos.size > MAX_PROGRESS_MEMOS && oldest !== undefined) {
      memos.delete(oldest)
    }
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
