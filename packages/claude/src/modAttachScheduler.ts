/**
 * Bounded lane scheduler for `/attach` request dispatch: serializes conversation-facing frames,
 * role registration/spawns, and per-agent turns while running independent agent/refresh work
 * concurrently up to a fixed cap.
 */

import type { HostRequest } from "./bridgeProtocol.ts"
import { isHostRequestPayload } from "./bridgeRequests.ts"
import { isRoleRequestPayload } from "./roleWire.ts"

/** Maximum number of pushed `/attach` requests dispatched concurrently. */
const ATTACH_DISPATCH_CONCURRENCY = 8

/** Scheduling lane of `request`, or undefined when it may run concurrently with every other frame. */
function laneForRequest(request: HostRequest): string | undefined {
  const { payload } = request
  if (isRoleRequestPayload(payload)) {
    const { kind } = payload
    if (kind === "role.register" || kind === "role.spawn") {
      return "role:spawn"
    }
    if (kind === "role.send" || kind === "role.stop" || kind === "role.refusals") {
      return `agent:${payload.agentId}`
    }
    return undefined
  }
  if (isHostRequestPayload(payload) && payload.kind === "ui.refresh") {
    return undefined
  }
  return "conversation"
}

interface AttachScheduler {
  readonly enqueue: (lane: string | undefined, task: () => Promise<void>) => void
  readonly drain: () => Promise<void>
  readonly failure: Promise<never>
}

interface QueuedTask {
  readonly lane: string | undefined
  readonly task: () => Promise<void>
}

interface SchedulerState {
  active: number
  failed: boolean
  firstError: unknown
  readonly maxConcurrency: number
  readonly busyLanes: Set<string>
  readonly laneQueues: Map<string, Array<() => Promise<void>>>
  readonly ready: QueuedTask[]
  readonly drainWaiters: Array<{ resolve: () => void; reject: (error: unknown) => void }>
  readonly rejectFailure: (error: unknown) => void
}

function settleDrain(state: SchedulerState): void {
  if (state.failed || state.active > 0 || state.ready.length > 0 || state.laneQueues.size > 0) {
    return
  }
  for (const waiter of state.drainWaiters.splice(0)) {
    waiter.resolve()
  }
}

function failScheduler(state: SchedulerState, error: unknown): void {
  if (state.failed) {
    return
  }
  state.failed = true
  state.firstError = error
  state.ready.length = 0
  state.laneQueues.clear()
  state.busyLanes.clear()
  state.rejectFailure(error)
  for (const waiter of state.drainWaiters.splice(0)) {
    waiter.reject(error)
  }
}

function releaseLane(state: SchedulerState, lane: string | undefined): void {
  if (state.failed || lane === undefined) {
    return
  }
  const pending = state.laneQueues.get(lane)
  const next = pending?.shift()
  if (next === undefined) {
    state.laneQueues.delete(lane)
    state.busyLanes.delete(lane)
    return
  }
  if (pending !== undefined && pending.length === 0) {
    state.laneQueues.delete(lane)
  }
  state.ready.push({ lane, task: next })
}

function runScheduledTask(state: SchedulerState, item: QueuedTask): void {
  state.active += 1
  item.task().then(
    () => {
      state.active -= 1
      releaseLane(state, item.lane)
      pumpScheduler(state)
      settleDrain(state)
    },
    (error: unknown) => {
      state.active -= 1
      failScheduler(state, error)
    },
  )
}

function pumpScheduler(state: SchedulerState): void {
  while (!state.failed && state.active < state.maxConcurrency && state.ready.length > 0) {
    const next = state.ready.shift()
    if (next === undefined) {
      return
    }
    runScheduledTask(state, next)
  }
}

/**
 * Schedules async delivery tasks with FIFO ordering per non-empty `lane` and at most
 * `maxConcurrency` tasks running concurrently overall.
 */
function createAttachScheduler(maxConcurrency = ATTACH_DISPATCH_CONCURRENCY): AttachScheduler {
  let rejectFailure: (error: unknown) => void = () => undefined
  const failure = new Promise<never>((_resolve, reject) => {
    rejectFailure = reject
  })
  // Prevent spurious unhandled rejection if `stream.next()` resolves/throws before `failure` is awaited.
  failure.catch(() => undefined)
  const state: SchedulerState = {
    active: 0,
    failed: false,
    firstError: undefined,
    maxConcurrency,
    busyLanes: new Set(),
    laneQueues: new Map(),
    ready: [],
    drainWaiters: [],
    rejectFailure,
  }
  const enqueue = (lane: string | undefined, task: () => Promise<void>): void => {
    if (state.failed) {
      return
    }
    if (lane !== undefined && state.busyLanes.has(lane)) {
      const queued = state.laneQueues.get(lane) ?? []
      queued.push(task)
      state.laneQueues.set(lane, queued)
      return
    }
    if (lane !== undefined) {
      state.busyLanes.add(lane)
    }
    state.ready.push({ lane, task })
    pumpScheduler(state)
  }
  const drain = (): Promise<void> => {
    if (state.failed) {
      return Promise.reject(state.firstError)
    }
    if (state.active === 0 && state.ready.length === 0 && state.laneQueues.size === 0) {
      return Promise.resolve()
    }
    return new Promise<void>((resolve, reject) => {
      state.drainWaiters.push({ resolve, reject })
    })
  }
  return { enqueue, drain, failure }
}

export type { AttachScheduler }
export { ATTACH_DISPATCH_CONCURRENCY, createAttachScheduler, laneForRequest }
