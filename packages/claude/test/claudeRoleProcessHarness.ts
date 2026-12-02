/**
 * Shared fixtures of the role process suites: a stub launcher, the start and turn helpers, and the
 * process-tree and record readers.
 */

import type { ChildProcess } from "node:child_process"
import { randomUUID } from "node:crypto"
import { readdir, readFile, realpath } from "node:fs/promises"
import { join } from "node:path"
import { settleAll } from "@makina/core/dispose.ts"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { unlessMissing } from "@makina/core/fsPath.ts"
import { signalProcessGroup } from "@makina/core/processGroup.ts"
import { spawnRoleProcess } from "@makina/core/runShell.ts"
import { TMP_VARIABLE } from "@makina/core/test/env.ts"
import { within } from "@makina/core/test/timing.ts"
import type { RoleEvent, RoleProcess, RoleSpec } from "../src/roleContract.ts"
import { createRoleProcessFactory } from "../src/roleProcess.ts"
import type { GroupSignal } from "../src/roleSession.ts"
import { stubFlags, stubSpec, writeClaudeLauncher } from "./fixtures/claudeStub.ts"

/** Every role a test started successfully, closed after it so a failed test cannot block the next one's session. */
const startedRoles = new Set<RoleProcess>()
/** Closes every role a finished test started; each test file runs it after every test. */
async function closeStartedRoles(): Promise<void> {
  const roles = [...startedRoles]
  startedRoles.clear()
  await settleAll(
    roles.map((role) => role.close(SHORT_GRACE_MS)),
    (failed) => `${failed} role process(es) failed to close`,
  )
}

const OTHER_SESSION_ID = "9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a"
const NO_SIGNAL = new AbortController().signal
const EXIT_WAIT_MS = 10_000
const PATH_VARIABLE = "PATH"
/** Modulus that keeps the low nine permission bits of a file mode. */
const OCTAL_MODE_BITS = 0o1000

const CLOSE_GRACE_MS = 1000
/** How long the abandoned-interrupt test waits before its interrupt's own signal gives up. */
const ABANDON_AFTER_MS = 100
const SHORT_GRACE_MS = 100
const INTERRUPT_GRACE_MS = 2000
const ABORT_AFTER_MS = 50
const COMPACT_PRE_TOKENS = 25_563

/** Starts `role` and records it for the afterEach close once the start has succeeded. */
async function startRole(role: RoleProcess, spec: RoleSpec, signal: AbortSignal): Promise<void> {
  await role.start(spec, signal)
  startedRoles.add(role)
}

interface Harness {
  readonly root: string
  readonly spec: RoleSpec
  readonly role: RoleProcess
}

/** A role on the stub, started in a fresh checkout; `env` sets the stub's scenario. */
async function startStub(
  makeScratch: () => Promise<string>,
  env: Record<string, string> = {},
  overrides: Partial<RoleSpec> = {},
  sessionId = randomUUID(),
): Promise<Harness> {
  const root = await realpath(await makeScratch())
  const executable = await writeClaudeLauncher(root)
  const spec = stubSpec(root, sessionId, {
    env: { [TMP_VARIABLE]: join(root, "tmp"), ...env },
    ...overrides,
  })
  const role = createRoleProcessFactory(() => stubFlags())(executable)
  await within(startRole(role, spec, NO_SIGNAL), "start")
  return { root, spec, role }
}

/**
 * A group signaller that cannot deliver `undelivered` (its failure is EPERM) and delivers every other
 * signal for real, so a test can break exactly one step of a process's teardown.
 */
function undeliverableGroupSignal(undelivered: NodeJS.Signals): GroupSignal {
  return (groupPid, signal) => {
    if (signal === undelivered) {
      return "EPERM: injected"
    }
    return signalProcessGroup(groupPid, signal)
  }
}

async function runTurn(role: RoleProcess, admissionId: string, text: string) {
  await within(role.send(admissionId, text, NO_SIGNAL), "send")
  return within(role.awaitTurn(admissionId, NO_SIGNAL), `turn ${admissionId}`)
}

function turnEventsOf(role: RoleProcess): Extract<RoleEvent, { kind: "turn" }>[] {
  return role
    .events()
    .filter((event): event is Extract<RoleEvent, { kind: "turn" }> => event.kind === "turn")
}

/** Settles the role's exit; the bounded wait fails the test instead of hanging. */
function exitOf(role: RoleProcess) {
  return within(role.exited, "exit", EXIT_WAIT_MS)
}

/** The exit status of a spawned process, as Node reports it. */
function childExit(child: ChildProcess): Promise<{ code: number | null; signal: string | null }> {
  return new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }))
  })
}

/** The launch record the stub writes when it starts. */
interface LaunchRecord {
  readonly argv: string[]
  readonly cwd: string
  readonly pid: number
  readonly env: Record<string, string>
}

async function launchRecord(path: string): Promise<LaunchRecord> {
  return JSON.parse(await readFile(path, "utf8"))
}

/** Starts a role whose start must be refused, returning the rejection message. */
async function startRejection(root: string, spec: RoleSpec): Promise<string> {
  const executable = await writeClaudeLauncher(root)
  const role = createRoleProcessFactory(() => stubFlags())(executable)
  return within(
    startRole(role, spec, NO_SIGNAL).then(
      () => "started",
      (error: unknown) => errorMessage(error),
    ),
    "refused start",
  )
}

/** Entries of a directory, or none when it does not exist. */
async function treeSnapshot(directory: string): Promise<string[]> {
  return (await unlessMissing(readdir(directory), [] as string[])).sort()
}

/** Longest the event-flood turn may take: its records are written and parsed before the process is killed. */

const FLOOD_TEST_TIMEOUT_MS = 60_000

/** Longest a close that must escalate to SIGKILL may take: its grace plus the TERMINATE grace. */

const ESCALATION_TEST_TIMEOUT_MS = 20_000

/** A sleeping process whose command line carries `sessionId`, spawned through the production spawner. */
function sleeper(sessionId: string, cwd: string) {
  return spawnRoleProcess("/bin/sh", ["-c", "sleep 30; :", sessionId], {
    cwd,
    env: Object.fromEntries([["PATH", "/usr/bin:/bin"]]),
  })
}

export {
  ABANDON_AFTER_MS,
  ABORT_AFTER_MS,
  CLOSE_GRACE_MS,
  COMPACT_PRE_TOKENS,
  childExit,
  closeStartedRoles,
  ESCALATION_TEST_TIMEOUT_MS,
  exitOf,
  FLOOD_TEST_TIMEOUT_MS,
  type Harness,
  INTERRUPT_GRACE_MS,
  launchRecord,
  NO_SIGNAL,
  OCTAL_MODE_BITS,
  OTHER_SESSION_ID,
  PATH_VARIABLE,
  runTurn,
  SHORT_GRACE_MS,
  sleeper,
  startRejection,
  startRole,
  startStub,
  treeSnapshot,
  turnEventsOf,
  undeliverableGroupSignal,
}
