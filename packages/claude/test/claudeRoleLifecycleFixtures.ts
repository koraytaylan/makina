import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { integrationWorktreePath, planBranchName, saveCheckpoint } from "@makina/core/checkpoint.ts"
import type { Checkpoint } from "@makina/core/checkpointTypes.ts"
import { asRefusal } from "@makina/core/errorMessage.ts"
import { gitOk } from "@makina/core/git.ts"
import { noop } from "@makina/core/noop.ts"
import { planDirPath } from "@makina/core/planPaths.ts"
import { ROLE_EXECUTABLE } from "@makina/core/roleHomeTrees.ts"
import type { SessionApi } from "@makina/core/sessions.ts"
import { initTestRepository } from "@makina/core/test/execution.ts"
import { within } from "@makina/core/test/timing.ts"
import { LOOPBACK_HOST } from "../src/bridgeProtocol.ts"
import type { CreateClaudeHost, McpToolCallResult } from "../src/contract.ts"
import { createClaudeHost } from "../src/host.ts"
import type {
  CreateRoleProcess,
  RoleBridge,
  RoleEvent,
  RoleProcess,
  RoleSpec,
} from "../src/roleContract.ts"
import { ROLE_CAP_MESSAGE } from "../src/roleProcessAdmission.ts"
import { createRoleSupervisor, type RoleSupervisor } from "../src/roleProcesses.ts"
import { PID_RECORD_FILE } from "../src/roleProcessRegistry.ts"
import { untilAborted } from "../src/roleSessionWrites.ts"
import { fakeQueue } from "./claudeLifecycleFixtures.ts"
import { POLL_ATTEMPTS, POLL_INTERVAL_MS } from "./claudeMcpHarness.ts"

/** One fake role process: its handle, a simulated crash, and the number of closes it received. */
interface FakeRole {
  readonly handle: RoleProcess
  /** Settles the role's exit: resolved, or rejected with `error` (default: the role's exit failure). */
  readonly crash: (error?: Error) => void
  readonly closes: () => number
  /** The specs the role was started with, oldest first. */
  readonly specs: () => readonly RoleSpec[]
}

/** Session adapter whose every call is recorded in `calls` and refused, so no model is prompted. */
export function recordingSessionApi(calls: string[]): SessionApi {
  const refuse = (name: string) => (): Promise<never> => {
    calls.push(name)
    return Promise.reject(new Error(`recorded ${name}`))
  }
  return new Proxy(
    {},
    {
      get: (_target, property) => {
        if (typeof property !== "string" || property === "then") {
          return
        }
        return refuse(property)
      },
    },
  ) as SessionApi
}

/** Label of every bounded wait in the role lifecycle suites. */
export const LABEL = "claude role lifecycle step"

/** Poll budget for background role work: at most `attempts` checks, `intervalMs` apart. */
export const POLL = { attempts: POLL_ATTEMPTS, intervalMs: POLL_INTERVAL_MS }

/** Wait that lets a settled-but-unobserved background step run before a negative assertion. */
export const SETTLE_MS = 20

/** A pid no live process has, so a stale record can never name a running process. */
export const DEAD_PID = 2_147_483_646

/** An owner engine that is no live process. */
export const DEAD_OWNER = { pid: DEAD_PID, startTime: "1" }

/** How one fake role process behaves: its start and close failures. */
export interface FakeRoleOptions {
  readonly startError?: Error
  /** When set, the role's start settles once this promise does, or rejects when its signal aborts. */
  readonly startGate?: Promise<void>
  readonly closeError?: Error
  /** When set, the role's exit rejects with it instead of resolving when the fake finishes. */
  readonly exitError?: Error
}

/** Fake role processes in creation order; `events` (when given) receives each close as "role.close". */
export function fakeRoles(
  optionsFor: (index: number) => FakeRoleOptions = () => ({}),
  events: string[] = [],
): { readonly create: CreateRoleProcess; readonly made: FakeRole[] } {
  const made: FakeRole[] = []
  const create: CreateRoleProcess = () => {
    const options = optionsFor(made.length)
    let closed = 0
    let exitFailure: Error | undefined
    const exit = Promise.withResolvers<Extract<RoleEvent, { kind: "exit" }>>()
    // An exit settles once; its first failure is the one the close and the state removal see.
    let exitSignalled = false
    const finishExit = (failure: Error | undefined): void => {
      exitSignalled = true
      exitFailure ??= failure
      if (exitFailure === undefined) {
        exit.resolve({ kind: "exit", code: 0, signal: null })
      } else {
        exit.reject(exitFailure)
      }
    }
    const unused = (): Promise<never> => Promise.reject(new Error("role turns are not used here"))
    const specs: RoleSpec[] = []
    const handle: RoleProcess = {
      sessionId: `fake-${made.length}`,
      start: (spec, startSignal) => {
        specs.push(spec)
        if (startSignal.aborted) {
          return Promise.reject(new Error("role start was aborted before any process was spawned"))
        }
        if (options.startError !== undefined) {
          return Promise.reject(options.startError)
        }
        if (options.startGate === undefined) {
          return Promise.resolve()
        }
        return untilAborted(options.startGate, startSignal)
      },
      send: unused,
      awaitTurn: unused,
      events: () => [],
      interrupt: unused,
      close: () => {
        closed += 1
        events.push("role.close")
        // A close that fails never reaps the process, so its exit stays pending as the real close leaves it.
        if (options.closeError === undefined) {
          finishExit(options.exitError)
        }
        // The real close awaits its exit, so an exit that rejected rejects the close with the same failure.
        const failure = exitFailure ?? options.closeError
        if (failure === undefined) {
          return Promise.resolve()
        }
        return Promise.reject(failure)
      },
      exited: exit.promise,
      exiting: () => exitSignalled,
    }
    const crash = (error: Error | undefined = options.exitError): void => finishExit(error)
    made.push({ handle, crash, closes: () => closed, specs: () => [...specs] })
    return handle
  }
  return { create, made }
}

/** The refusal of a start once every role process slot is taken. */
export const CAP_REFUSAL = asRefusal(ROLE_CAP_MESSAGE)

/** A role spec for one session, carrying no rules and no confinement. */
export function lifecycleRoleSpec(sessionId: string): RoleSpec {
  return {
    sessionId,
    title: `role ${sessionId}`,
    cwd: "/work/role",
    pin: { model: "haiku", effort: "low" },
    rules: [],
    env: {},
    stateDir: `/work/state/${sessionId}`,
    confinement: undefined,
    bridge: { url: `http://${LOOPBACK_HOST}:9/mcp`, token: "fixture-token" },
    maskPaths: [],
  }
}

/** A supervisor over fake role processes with a zero drain grace. */
export function supervisorOver(create: CreateRoleProcess): RoleSupervisor {
  return createRoleSupervisor({ createProcess: create, executable: ROLE_EXECUTABLE, graceMs: 0 })
}

/** How many of `sessionIds` the supervisor holds live, a starting role included. */
export function liveCount(supervisor: RoleSupervisor, sessionIds: readonly string[]): number {
  return sessionIds.filter((sessionId) => supervisor.process(sessionId) !== undefined).length
}

/** The rejection of `work`, waited for at most `timeoutMs`; the caller fails when the work resolves instead. */
export async function failureOf(work: Promise<unknown>, timeoutMs?: number): Promise<Error> {
  const outcome = await within(
    work.then(
      () => undefined,
      (error: unknown) => error,
    ),
    LABEL,
    timeoutMs,
  )
  if (!(outcome instanceof Error)) {
    throw new Error("expected the work to be refused")
  }
  return outcome
}

/** Writes one role's pid record under the state root, as a role process driver does. */
export async function writePidRecord(
  stateRoot: string,
  name: string,
  text: string,
): Promise<string> {
  const directory = join(stateRoot, name)
  await mkdir(directory, { recursive: true })
  const path = join(directory, PID_RECORD_FILE)
  await writeFile(path, text)
  return path
}

/**
 * The text of a valid pid record: the process, its start time, the session it serves and its owning
 * engine. The owner defaults to a pid no process holds, so the record is an orphan.
 */
export function recordText(
  pid: number,
  startTime: string,
  sessionId: string,
  owner: { pid: number; startTime: string } = DEAD_OWNER,
): string {
  return JSON.stringify({ pid, startTime, sessionId, owner })
}

/** A role bridge that records its close and registers nothing. */
export function fakeBridge(events: string[]): RoleBridge {
  return {
    url: `http://${LOOPBACK_HOST}:9/mcp`,
    register: () => ({ token: "unused" }),
    unregister: noop,
    close: () => {
      events.push("bridge.close")
      return Promise.resolve()
    },
  }
}

/** A bridge queue whose close lands in `events`. */
export function eventQueue(events: string[]) {
  return fakeQueue(events).queue
}

/** A tool answer carrying `text`, as a role's invoker returns it. */
export function textAnswer(text: string): McpToolCallResult {
  return { content: [{ type: "text", text }], isError: false }
}

/** A role invoker that records each call it receives and answers with its name. */
export function recordingInvoker(): {
  readonly calls: { name: string; args: unknown }[]
  readonly invoke: (name: string, args: unknown) => Promise<McpToolCallResult>
} {
  const calls: { name: string; args: unknown }[] = []
  return {
    calls,
    invoke: (name, args) => {
      calls.push({ name, args })
      return Promise.resolve(textAnswer(`ran ${name}`))
    },
  }
}

/** A Claude host with a recording session adapter, so adoption of a saved run is observable. */
export function recordingHost(calls: string[]): CreateClaudeHost {
  return (config) => {
    const parts = createClaudeHost(config)
    return {
      ...parts,
      host: {
        ...parts.host,
        sessions: { api: recordingSessionApi(calls), dispose: () => Promise.resolve() },
      },
    }
  }
}

/** A git repository with one committed file and a checkpoint of `phase` for `slug`, owned by `sessionId`. */
export async function savedRun(
  root: string,
  slug: string,
  phase: Checkpoint["phase"],
  sessionId: string,
): Promise<void> {
  await initTestRepository(root)
  await writeFile(join(root, "README.md"), "fixture\n")
  await gitOk(root, ["add", "--", "README.md"])
  await gitOk(root, ["commit", "-qm", "test: seed repository"])
  const checkpoint: Checkpoint = {
    slug,
    planDir: planDirPath(root, slug),
    baseBranch: "main",
    base: (await gitOk(root, ["rev-parse", "HEAD"])).trim(),
    phase,
    planBranch: planBranchName(slug),
    integrationWorktree: integrationWorktreePath(root, slug),
    startedAt: Date.now(),
    updatedAt: Date.now(),
    tasks: {},
  }
  checkpoint.invokingSessionID = sessionId
  await saveCheckpoint(root, checkpoint)
}
