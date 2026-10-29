import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { integrationWorktreePath, planBranchName, saveCheckpoint } from "../src/checkpoint.ts"
import type { CreateClaudeHost, McpToolCallResult } from "../src/claude/contract.ts"
import { createClaudeHost } from "../src/claude/host.ts"
import type {
  CreateRoleProcess,
  RoleBridge,
  RoleEvent,
  RoleProcess,
  RoleSpec,
} from "../src/claude/roleContract.ts"
import { ROLE_PID_FILE } from "../src/claude/rolePids.ts"
import { createRoleSupervisor, type RoleSupervisor } from "../src/claude/roleProcesses.ts"
import { gitOk } from "../src/git.ts"
import { noop } from "../src/noop.ts"
import { planDirPath } from "../src/planPaths.ts"
import type { SessionApi } from "../src/sessions.ts"
import type { Checkpoint } from "../src/types.ts"
import { fakeQueue } from "./claudeLifecycleFixtures.ts"
import { initTestRepository } from "./execution.ts"
import { within } from "./timing.ts"

/** Fields after the state field and before starttime in /proc/<pid>/stat. */
const STAT_FIELDS_BEFORE_START = 18

/** Label of every bounded wait in the role lifecycle suites. */
export const LABEL = "claude role lifecycle step"

/** Poll budget for background role work: at most `attempts` checks, `intervalMs` apart. */
export const POLL = { attempts: 200, intervalMs: 2 }

/** Wait that lets a settled-but-unobserved background step run before a negative assertion. */
export const SETTLE_MS = 20

/** A pid no live process has, so a stale record can never name a running process. */
export const DEAD_PID = 2_147_483_646

/** Process id and start time of the /proc fixtures the reaper reads in tests. */
export const FIXTURE_PID = 4242
export const FIXTURE_START = "777"

/** One fake role process: its handle, a simulated crash, and the number of closes it received. */
export interface FakeRole {
  readonly handle: RoleProcess
  readonly crash: () => void
  readonly closes: () => number
}

/** How one fake role process behaves: its start and close failures. */
export interface FakeRoleOptions {
  readonly startError?: Error
  /** When set, the role's start settles only once this promise does. */
  readonly startGate?: Promise<void>
  readonly closeError?: Error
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
    let finish: () => void = noop
    const exited = new Promise<Extract<RoleEvent, { kind: "exit" }>>((resolve) => {
      finish = () => {
        resolve({ kind: "exit", code: 0, signal: null })
      }
    })
    const unused = (): Promise<never> => Promise.reject(new Error("role turns are not used here"))
    const handle: RoleProcess = {
      sessionId: `fake-${made.length}`,
      start: () => {
        if (options.startError !== undefined) {
          return Promise.reject(options.startError)
        }
        return options.startGate ?? Promise.resolve()
      },
      send: unused,
      awaitTurn: unused,
      events: () => [],
      interrupt: unused,
      close: () => {
        closed += 1
        events.push("role.close")
        finish()
        if (options.closeError === undefined) {
          return Promise.resolve()
        }
        return Promise.reject(options.closeError)
      },
      exited,
    }
    made.push({ handle, crash: finish, closes: () => closed })
    return handle
  }
  return { create, made }
}

/** A role spec for one session, carrying no rules and no confinement. */
export function roleSpec(sessionId: string): RoleSpec {
  return {
    sessionId,
    title: `role ${sessionId}`,
    cwd: "/work/role",
    pin: { model: "haiku", effort: "low" },
    rules: [],
    env: {},
    stateDir: `/work/state/${sessionId}`,
    confinement: undefined,
    bridge: { url: "http://127.0.0.1:9/mcp", token: "fixture-token" },
    maskPaths: [],
  }
}

/** A supervisor over fake role processes with a zero drain grace. */
export function supervisorOver(create: CreateRoleProcess): RoleSupervisor {
  return createRoleSupervisor({ createProcess: create, executable: "claude", graceMs: 0 })
}

/** The rejection of `work`; the caller fails when the work resolves instead. */
export async function failureOf(work: Promise<unknown>): Promise<Error> {
  const outcome = await within(
    work.then(
      () => undefined,
      (error: unknown) => error,
    ),
    LABEL,
  )
  if (!(outcome instanceof Error)) {
    throw new Error("expected the work to be refused")
  }
  return outcome
}

/** A /proc stat line whose start time field is `startTicks`, as the reaper reads it. */
export function statLine(startTicks: string): string {
  const after = ["S", ...Array.from({ length: STAT_FIELDS_BEFORE_START }, () => "0"), startTicks]
  return `1 (role) ${after.join(" ")}`
}

/** A fake /proc mount with one process of `pid` started at `startTicks`, and a self entry. */
export async function fakeProc(root: string, pid: number, startTicks: string): Promise<string> {
  const procRoot = join(root, "proc")
  await mkdir(join(procRoot, "self"), { recursive: true })
  await writeFile(join(procRoot, "self", "stat"), statLine("1"))
  await mkdir(join(procRoot, String(pid)), { recursive: true })
  await writeFile(join(procRoot, String(pid), "stat"), statLine(startTicks))
  return procRoot
}

/** Writes one role's pid record under the state root, as a role process driver does. */
export async function writePidRecord(
  stateRoot: string,
  name: string,
  text: string,
): Promise<string> {
  const directory = join(stateRoot, name)
  await mkdir(directory, { recursive: true })
  const path = join(directory, ROLE_PID_FILE)
  await writeFile(path, text)
  return path
}

/** The text of a valid pid record. */
export function recordText(pid: number, pgid: number, startTicks: string): string {
  return JSON.stringify({ pid, pgid, startTicks })
}

/** A spy over group signals that signals nothing. */
export function signalSpy(): {
  readonly sent: string[]
  readonly signal: (pgid: number, name: NodeJS.Signals) => void
} {
  const sent: string[] = []
  return {
    sent,
    signal: (pgid, name) => {
      sent.push(`${name}:${pgid}`)
    },
  }
}

/** A role bridge that records its close and registers nothing. */
export function fakeBridge(events: string[]): RoleBridge {
  return {
    url: "http://127.0.0.1:9/mcp",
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
