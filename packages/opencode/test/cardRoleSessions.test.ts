/** A role session's row on its card: reported running at its spawn and ended once at its confirmed finish. */
import { beforeEach, expect, test } from "bun:test"
import type { AgentReport } from "@makina/core/cardAgents.ts"
import {
  MAX_REPORTED_SESSIONS,
  recordRoleTurn,
  reportedSessions,
} from "@makina/core/cardRoleSessions.ts"
import { PARENT_ID_KEY } from "@makina/core/externalKeys.ts"
import {
  finishAfterTurn,
  finishTrackedSession,
  spawnTrackedSession,
} from "@makina/core/factoryRoleSessions.ts"
import { implementingArchitectRules } from "@makina/core/factoryRoles.ts"
import { mapSequentially } from "@makina/core/sequential.ts"
import { SessionInterruptedError } from "@makina/core/sessionInterruptedError.ts"
import type { SessionApi, SpawnOptions } from "@makina/core/sessions.ts"
import { runCardAgentSink } from "@makina/core/taskStages.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { retainingSessionApi } from "./sessionApi.ts"

const scratch = scratchDirectories("makina-card-role-sessions-")

const PARENT = "parent"

beforeEach(() => reportedSessions().clear())

/** A host that creates sessions `s1`, `s2`, ... and confirms or rejects each interrupt. */
function host(directory: string, confirm = true): SessionApi {
  let created = 0
  return retainingSessionApi(directory, {
    create: () => {
      created += 1
      return Promise.resolve({ id: `s${created}` })
    },
    prompt: () => Promise.reject(new Error("no turn here")),
    interrupt: () => {
      if (confirm) {
        return Promise.resolve({})
      }
      return Promise.reject(new Error("host interrupt rejected"))
    },
  })
}

/** The spawn options of a role in `directory`. */
function spawnOf(directory: string, signal?: AbortSignal): SpawnOptions {
  return {
    [PARENT_ID_KEY]: PARENT,
    title: "Reviewer: widget",
    directory,
    permissions: implementingArchitectRules(),
    model: "provider/reviewer",
    ...(signal && { signal }),
  }
}

/** Run-scoped dependencies over `api`, driving `card` of a plan, with their listener's reports. */
function runOf(
  api: SessionApi,
  root: string,
  options: { card?: string; throwing?: boolean } = { card: "widget" },
) {
  const reports: AgentReport[] = []
  const untracked: string[] = []
  const deps = {
    api,
    root,
    plan: { slug: "0001-plan", toolchains: undefined },
    drivenTask: options.card,
    onTaskStage: (event: { agent?: AgentReport }) => {
      if (event.agent !== undefined) {
        reports.push(event.agent)
      }
      if (options.throwing) {
        throw new Error("board unavailable")
      }
    },
    log: () => undefined,
    untrackSession: (id: string) => untracked.push(id),
  }
  return { deps, reports, untracked }
}

/** Spawn a reviewer that states its role and note on `deps`' card. */
function spawnReviewer(
  deps: ReturnType<typeof runOf>["deps"],
  directory: string,
  signal?: AbortSignal,
) {
  return spawnTrackedSession(deps as never, spawnOf(directory, signal), {
    role: "reviewer",
    note: "scope 2 of 3",
    sink: runCardAgentSink(deps as never),
  })
}

test("a spawn reports its session running on its card with its role, note and model", async () => {
  const root = await scratch()
  const { deps, reports } = runOf(host(root), root)
  const id = await spawnReviewer(deps, root)
  expect(reports).toHaveLength(1)
  expect(reports[0]).toMatchObject({
    id,
    kind: "role",
    role: "reviewer",
    note: "scope 2 of 3",
    model: "provider/reviewer",
    state: "running",
  })
})

test("a confirmed finish after a turn that returned reports done once", async () => {
  const root = await scratch()
  const { deps, reports, untracked } = runOf(host(root), root)
  const id = await spawnReviewer(deps, root)
  await finishAfterTurn(deps, PARENT, id, { value: "report" })
  await finishAfterTurn(deps, PARENT, id, { value: "report" })
  expect(reports.map((row) => row.state)).toEqual(["running", "done"])
  expect(untracked).toEqual([id, id])
  expect(reportedSessions().has(id)).toBe(false)
})

test("a finish after a failed turn reports failed, and after a stop or abort reports stopped", async () => {
  const root = await scratch()
  const stop = new AbortController()
  const { deps, reports } = runOf(host(root), root)
  const failed = await spawnReviewer(deps, root)
  await finishAfterTurn(deps, PARENT, failed, { error: new Error("turn failed") })
  const interrupted = await spawnReviewer(deps, root)
  await finishAfterTurn(deps, PARENT, interrupted, { error: new SessionInterruptedError("stop") })
  const aborted = await spawnReviewer(deps, root, stop.signal)
  stop.abort(new Error("stop requested"))
  await finishAfterTurn(deps, PARENT, aborted, { error: stop.signal.reason })
  const ends = reports.filter((row) => row.state !== "running")
  expect(ends.map((row) => [row.id, row.state])).toEqual([
    [failed, "failed"],
    [interrupted, "stopped"],
    [aborted, "stopped"],
  ])
})

test("a finish told no outcome reports the turn recorded for the session, else stopped", async () => {
  const root = await scratch()
  const { deps, reports } = runOf(host(root), root)
  const recorded = await spawnReviewer(deps, root)
  recordRoleTurn(recorded, { value: "report" })
  const bare = await spawnReviewer(deps, root)
  await finishTrackedSession(deps, PARENT, recorded)
  await finishTrackedSession(deps, PARENT, bare)
  const ends = reports.filter((row) => row.state !== "running")
  expect(ends.map((row) => row.state)).toEqual(["done", "stopped"])
})

test("an unconfirmed finish leaves the row running and the session registered", async () => {
  const root = await scratch()
  const { deps, reports, untracked } = runOf(host(root, false), root)
  const id = await spawnReviewer(deps, root)
  const failure = await finishAfterTurn(deps, PARENT, id, { value: "report" }).then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(failure).toBeInstanceOf(Error)
  expect(reports.map((row) => row.state)).toEqual(["running"])
  expect(untracked).toEqual([])
  expect(reportedSessions().has(id)).toBe(true)
})

test("a spawn with no card, no listener or no stated agent reports nothing and registers nothing", async () => {
  const root = await scratch()
  const noCard = runOf(host(root), root, { card: undefined })
  await spawnReviewer(noCard.deps, root)
  const bare = runOf(host(root), root)
  await spawnTrackedSession(bare.deps as never, spawnOf(root))
  const noListener = { ...runOf(host(root), root).deps, onTaskStage: undefined }
  await spawnReviewer(noListener as never, root)
  expect(noCard.reports).toEqual([])
  expect(bare.reports).toEqual([])
  expect(reportedSessions().size).toBe(0)
})

test("a listener that throws changes neither the spawn nor the finish", async () => {
  const root = await scratch()
  const { deps, untracked } = runOf(host(root), root, { card: "widget", throwing: true })
  const id = await spawnReviewer(deps, root)
  await finishAfterTurn(deps, PARENT, id, { value: "report" })
  expect(untracked).toEqual([id])
})

test("the registry remembers at most a bounded number of sessions, the oldest forgotten first", async () => {
  const root = await scratch()
  const { deps } = runOf(host(root), root)
  const ids = await mapSequentially(Array.from({ length: MAX_REPORTED_SESSIONS + 1 }), () =>
    spawnReviewer(deps, root),
  )
  expect(reportedSessions().size).toBe(MAX_REPORTED_SESSIONS)
  expect(reportedSessions().has(ids[0] ?? "")).toBe(false)
  expect(reportedSessions().has(ids.at(-1) ?? "")).toBe(true)
})
