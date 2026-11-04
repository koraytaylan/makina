import { expect, test } from "bun:test"
import { access, mkdir, mkdtemp, realpath } from "node:fs/promises"
import { join } from "node:path"
import { fixtureScratchRoot } from "../src/execution.ts"
import { OPENCODE_MODEL_GRAMMAR } from "../src/opencode/modelGrammar.ts"
import { promptAndExtract } from "../src/promptTurn.ts"
import { spawnSession } from "../src/roleSpawn.ts"
import { startActivityHeartbeat } from "../src/sessionActivity.ts"
import { type SessionApi, sessionCheckoutRoot, sessionLocation } from "../src/sessions.ts"
import { SessionTurnError } from "../src/sessionTurnError.ts"
import { initTestRepository, removeFixtures } from "./execution.ts"
import { HungTurn } from "./hungTurnSession.ts"
import {
  HEARTBEAT_QUEUE_MS,
  SHORT_TURN_TIMEOUT_MS,
  setupApi,
  spawnOptions,
} from "./sessionsHarness.ts"

const HEARTBEAT_LONG_INTERVAL_MS = 60_000

test("starting a heartbeat only reports progress; milestones wait for the first tick", async () => {
  const calls: string[] = []
  const progress: Record<string, unknown>[] = []
  const api = {
    modelGrammar: OPENCODE_MODEL_GRAMMAR,
    synthetic: () => {
      calls.push("synthetic")
      return Promise.resolve()
    },
  } as unknown as SessionApi
  const stop = startActivityHeartbeat(api, "main", "working", {
    intervalMs: HEARTBEAT_LONG_INTERVAL_MS,
    notify: true,
    progress: (update) => {
      progress.push(update)
      return Promise.resolve()
    },
  })
  await Bun.sleep(HEARTBEAT_QUEUE_MS)
  stop()
  expect(progress).toEqual([{ status: "running", detail: "working" }])
  expect(calls).toEqual([])
})

test("a session's directory is the one the host reports, and an absent one is refused", async () => {
  const reports = (info: Record<string, unknown>) =>
    ({ modelGrammar: OPENCODE_MODEL_GRAMMAR, get: () => Promise.resolve(info) }) as never
  expect(await sessionLocation(reports({ directory: "/wt" }), "test-session")).toBe("/wt")
  await expect(sessionLocation(reports({}), "test-session")).rejects.toThrow(
    "cannot determine the session's repository directory",
  )
})

test("a session's checkout root is the Git top level above its location, and a non-Git location is refused", async () => {
  await mkdir(fixtureScratchRoot(), { recursive: true })
  const scratch = await realpath(await mkdtemp(join(fixtureScratchRoot(), "makina-session-root-")))
  try {
    const repo = join(scratch, "repo")
    const nested = join(repo, "packages", "app")
    const plain = join(scratch, "plain")
    await mkdir(nested, { recursive: true })
    await mkdir(plain)
    await initTestRepository(repo)
    const located = (directory: string) => ({
      get: () => Promise.resolve({ directory }),
    })
    expect(await sessionCheckoutRoot(located(nested) as never, "test-session")).toBe(repo)
    await expect(sessionCheckoutRoot(located(plain) as never, "test-session")).rejects.toThrow(
      `refused: ${plain} is not a git repository`,
    )
  } finally {
    await removeFixtures([scratch])
  }
})

test("a prompt that outlives its turn limit is interrupted and fails terminally", async () => {
  const api = new HungTurn()
  const failure = await promptAndExtract(api, "s1", "loop forever", {
    retries: 3,
    backoffMs: 1,
    turnLimitMs: SHORT_TURN_TIMEOUT_MS,
  }).catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(SessionTurnError)
  expect((failure as Error).message).toContain(`exceeded ${SHORT_TURN_TIMEOUT_MS} ms`)
  expect(api.interrupts).toBe(1)
})

test("a caller's own stop is not reported as a turn-limit expiry", async () => {
  const api = new HungTurn()
  const stop = new AbortController()
  const turn = promptAndExtract(api, "s1", "loop forever", {
    retries: 0,
    backoffMs: 1,
    signal: stop.signal,
  }).catch((error: unknown) => error)
  stop.abort()
  const failure = await turn
  expect(failure).not.toBeInstanceOf(SessionTurnError)
  expect((failure as Error).message).toContain("interrupted")
})

test("a failing environment clear still removes the role's private scratch", async () => {
  let scratch = ""
  const api = setupApi({
    get: () => Promise.resolve({ directory: "/wt" }),
    environment: (input: { variables: Record<string, string> }) => {
      scratch = input.variables.TMPDIR
      return Promise.reject(new Error("environment unavailable"))
    },
    clearEnvironment: () => Promise.reject(new Error("clear failed")),
    remove: () => Promise.resolve(),
  })
  await spawnSession(api, spawnOptions).catch(() => undefined)
  expect(scratch).not.toBe("")
  await expect(access(scratch)).rejects.toThrow()
})
