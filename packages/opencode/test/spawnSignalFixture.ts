/** A stop that reaches a role's spawn at a chosen moment: while it looks up its parent, or just after its session exists. */
import type { FakeApi } from "./factoryE2eFakeApi.ts"

/** The notice every role spawn makes first, before it reads its parent and asks the host to create a session. */
const CREATING_NOTICE = "Creating a role session in its checkout."

/** The parent every role of the e2e harness is spawned under. */
const SPAWN_PARENT = "fake-parent"

/** When the stop arrives: while the spawn reads its parent, or right after the host created the session. */
type StopMoment = "before the session exists" | "after the session exists"

/** Both moments, so one expectation is held to each: the outcome must not depend on which it was. */
const STOP_MOMENTS: readonly StopMoment[] = [
  "before the session exists",
  "after the session exists",
]

/** What a test learns of its stop. */
interface SpawnStop {
  /** The reason the run's signal was aborted with. */
  readonly reason: Error
  /** Whether the stop has arrived: a test whose spawn never came would otherwise prove nothing. */
  readonly arrived: () => boolean
}

/**
 * Abort `controller` during the `spawn`-th role spawn of the run (counted from zero): while the spawn
 * reads its parent, or right after the host created its session. The count is of spawns, so a test
 * names the role it stops by what ran before it, and its expectations name the sessions that existed.
 */
function stopAtSpawn(
  api: FakeApi,
  controller: AbortController,
  at: { spawn: number; moment: StopMoment },
): SpawnStop {
  const reason = new Error("the run was stopped during a role spawn")
  let armed = false
  let stopped = false
  const stop = (): void => {
    stopped = true
    controller.abort(reason)
  }
  const synthetic = api.synthetic.bind(api)
  api.synthetic = (input) => {
    if (input.description === CREATING_NOTICE && api.created.length === at.spawn) {
      armed = true
    }
    return synthetic(input)
  }
  if (at.moment === "before the session exists") {
    const get = api.get.bind(api)
    api.get = (input) => {
      if (armed && !stopped && input.sessionID === SPAWN_PARENT) {
        stop()
      }
      return get(input)
    }
  } else {
    const create = api.create.bind(api)
    api.create = async (input) => {
      const made = await create(input)
      if (armed && !stopped) {
        stop()
      }
      return made
    }
  }
  return { reason, arrived: () => stopped }
}

/** The titles of the sessions a run's host created, in order. */
function createdTitles(api: FakeApi): string[] {
  return api.created.map((entry) => String(entry.title))
}

export type { SpawnStop, StopMoment }
export { CREATING_NOTICE, createdTitles, STOP_MOMENTS, stopAtSpawn }
