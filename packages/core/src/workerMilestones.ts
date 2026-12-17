import { AsyncLocalStorage } from "node:async_hooks"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { REPEAT, repeatSequentially, untilAborted } from "./sequential.ts"

type SendMilestone = (signal?: AbortSignal) => Promise<void>
type ScheduleMilestone = (send: SendMilestone, outcome: boolean) => Promise<void>
type MilestoneParent = string | { id: string; signal?: AbortSignal; outcome?: boolean }

const MAX_PENDING_OUTCOMES = 8
const MILESTONE_DRAIN_MS = 2000

function scope() {
  return reloadSafeRegistry("worker-milestones", () => new AsyncLocalStorage<ScheduleMilestone>())
}

/** Roles nested inside a task inherit its delivery queue, including session setup and teardown. */
function scheduleMilestone(
  parent: MilestoneParent,
  deliver: (parentId: string, signal?: AbortSignal) => Promise<void>,
): Promise<void> {
  let options: Exclude<MilestoneParent, string>
  if (typeof parent === "string") {
    options = { id: parent }
  } else {
    options = parent
  }
  const schedule = scope().getStore()
  if (!schedule) {
    return deliver(options.id, options.signal)
  }
  return schedule((signal) => {
    if (options.signal && signal) {
      return deliver(options.id, AbortSignal.any([options.signal, signal]))
    }
    return deliver(options.id, options.signal ?? signal)
  }, options.outcome === true)
}

/** Await enough earlier deliveries to keep the FIFO backlog within the cap plus one per active worker. */
function queueOutcome(
  outcomes: Promise<void>[],
  pending: Map<string | symbol, SendMilestone>,
  task: string,
  { send, parent }: { send: SendMilestone; parent?: AbortSignal },
): Promise<void> {
  const wait = outcomes.at(-MAX_PENDING_OUTCOMES) ?? Promise.resolve()
  const report = Promise.withResolvers<void>()
  outcomes.push(report.promise)
  pending.set(Symbol(task), async (signal) => {
    try {
      await send(signal)
    } finally {
      outcomes.shift()
      report.resolve()
    }
  })
  if (parent) {
    return untilAborted(wait, parent)
  }
  return wait
}

function duringTask<T>(schedule: ScheduleMilestone, work: () => T): T {
  let finished = false
  return scope().run((send, outcome) => {
    if (finished && !outcome) {
      return Promise.resolve()
    }
    finished ||= outcome
    return schedule(send, outcome)
  }, work)
}

/**
 * One ordered chat writer per pool. Only the latest waiting progress per task survives. Terminal
 * reports supersede that task's progress. Each worker can queue one beyond the outcome cap
 * before it waits for space. When workers finish, one grace period bounds the entire backlog.
 */
function workerMilestones(parent: AbortSignal | undefined, warn: (message: string) => void) {
  const expiry = new AbortController()
  const pending = new Map<string | symbol, SendMilestone>()
  let sending: { task: string; cancel: AbortController } | undefined
  const outcomes: Promise<void>[] = []
  let drain: Promise<void> | undefined
  let closed = false
  const step = async (): Promise<typeof REPEAT | undefined> => {
    const next = pending.entries().next()
    if (next.done) {
      drain = undefined
      return
    }
    const [key, send] = next.value
    pending.delete(key)
    if (typeof key === "string") {
      const cancel = new AbortController()
      sending = { task: key, cancel }
      const signal = (parent && AbortSignal.any([parent, cancel.signal])) || cancel.signal
      await send(signal)
      sending = undefined
    } else {
      await send(expiry.signal)
    }
    return REPEAT
  }
  const schedule = (task: string, send: SendMilestone, outcome: boolean): Promise<void> => {
    if (closed) {
      return Promise.resolve()
    }
    pending.delete(task)
    let wait = Promise.resolve()
    if (outcome) {
      if (sending?.task === task) {
        sending.cancel.abort()
      }
      wait = queueOutcome(outcomes, pending, task, { send, parent })
    } else if (!parent?.aborted) {
      pending.set(task, send)
    }
    drain ??= repeatSequentially(step)
    return wait
  }
  return {
    during<T>(task: string, work: () => T): T {
      return duringTask((send, outcome) => schedule(task, send, outcome), work)
    },
    async [Symbol.asyncDispose]() {
      closed = true
      sending?.cancel.abort()
      for (const key of pending.keys()) {
        if (typeof key === "string") {
          pending.delete(key)
        }
      }
      const timer = setTimeout(() => {
        warn(
          `chat delivery did not finish for ${outcomes.length} task outcome(s) before the run continued`,
        )
        expiry.abort()
      }, MILESTONE_DRAIN_MS)
      try {
        await drain
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

export type { MilestoneParent }
export { MAX_PENDING_OUTCOMES, scheduleMilestone, workerMilestones }
