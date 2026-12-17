/**
 * A task's update for the people who follow its plan: kept from its implementer's report, and told
 * only once the task has passed its gates and its review and has landed.
 */
import { saveCheckpoint } from "./checkpoint.ts"
import type { Checkpoint, TaskCheckpoint } from "./checkpointTypes.ts"
import { parseDeveloperReport } from "./developerReport.ts"
import { errorMessage } from "./errorMessage.ts"
import { printableStart } from "./excerpt.ts"
import type { FactoryDeps } from "./factoryTypes.ts"
import { MAX_UPDATE_CHARACTERS, type RunTracker, taskLandedText } from "./planFollowers.ts"
import { createSerializer, untilAborted } from "./sequential.ts"
import type { Task } from "./types.ts"

const MAX_PENDING_UPDATES = 32
/** One grace period for the entire backlog when workers finish. */
const UPDATE_DRAIN_MS = 2000

/**
 * Keep the update of a report that claims completion, as one printable, bounded line. A later
 * report without one keeps the earlier update, since it describes the task as a whole.
 */
function keepTaskUpdate(tstate: TaskCheckpoint, reply: string): void {
  const update = parseDeveloperReport(reply)?.update
  if (update !== undefined) {
    tstate.update = printableStart(update.trim(), MAX_UPDATE_CHARACTERS)
  }
}

/**
 * Each durable landing queues its own count and note in landing order. Only the
 * notification queue waits for the tracker. Drain it under the run lock before
 * delivery or settlement. Stop and expiry cut short lookup waits and cancel pending posts.
 */
function createTaskUpdates(
  deps: Pick<FactoryDeps, "root" | "log" | "signal" | "config">,
  checkpoint: Checkpoint,
  tracker: RunTracker,
  initial: { done: number; total: number },
) {
  const { root, log } = deps
  const { slug } = checkpoint
  const expiry = new AbortController()
  const signal = (deps.signal && AbortSignal.any([deps.signal, expiry.signal])) || expiry.signal
  const serialize = createSerializer()
  let { done } = initial
  let pending = 0
  let tail = Promise.resolve()
  const landed = ({ id, title }: Pick<Task, "id" | "title">): void => {
    done += 1
    const tstate = checkpoint.tasks[id]
    if (deps.config.source === undefined || signal.aborted || tstate.followersTold) {
      return
    }
    if (pending >= MAX_PENDING_UPDATES) {
      log(
        `task ${id}: its progress comment was skipped because ${pending} earlier comments are still pending`,
      )
      return
    }
    const task = { slug, title, done, total: initial.total, update: tstate.update }
    pending += 1
    tail = serialize(async () => {
      try {
        if (signal.aborted || tstate.followersTold) {
          return
        }
        // Only the read-only lookup can safely outlive the queue.
        const followers = await untilAborted(tracker.followers(), signal)
        signal.throwIfAborted()
        if (followers === undefined) {
          return
        }
        // A stop or failed POST can lose a comment, never repeat it.
        tstate.followersTold = true
        await saveCheckpoint(root, checkpoint)
        await followers.tell(taskLandedText(root, task), signal)
      } catch (error) {
        log(`task ${id}: its plan's followers were not told that it landed: ${errorMessage(error)}`)
      } finally {
        pending -= 1
      }
    })
  }
  return {
    landed,
    drain: async () => {
      if (pending === 0) {
        return
      }
      const timer = setTimeout(() => {
        expiry.abort(new Error(`plan ${slug}: the wait for ${pending} progress comment(s) ended`))
      }, UPDATE_DRAIN_MS)
      try {
        await tail
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

export { createTaskUpdates, keepTaskUpdate, MAX_PENDING_UPDATES, UPDATE_DRAIN_MS }
