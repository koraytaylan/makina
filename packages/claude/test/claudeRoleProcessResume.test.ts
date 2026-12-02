import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { chmod, mkdir, readFile, realpath, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { ROLE_RECORD_FILE } from "@makina/claude-guard/hooks/guardSupport.ts"
import { PRIVATE_DIRECTORY_MODE } from "@makina/core/fsPath.ts"
import { signalProcessGroup } from "@makina/core/processGroup.ts"
import { CLAUDE_HOME_DIRECTORY } from "@makina/core/roleHomeTrees.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { within } from "@makina/core/test/timing.ts"
import { createRoleProcessFactory } from "../src/roleProcess.ts"
import { readPidRecord } from "../src/roleProcessRegistry.ts"
import { CLAUDE_PROJECTS_DIRECTORY, ROLE_RECORD_MALFORMED } from "../src/roleProcessStateFiles.ts"
import { SESSION_ID } from "./claudeRoleHarness.ts"
import {
  CLOSE_GRACE_MS,
  closeStartedRoles,
  launchRecord,
  NO_SIGNAL,
  runTurn,
  startRejection,
  startRole,
  startStub,
} from "./claudeRoleProcessHarness.ts"
import {
  persistTranscript,
  stubFlags,
  stubSpec,
  writeClaudeLauncher,
} from "./fixtures/claudeStub.ts"
import { STUB_MODE, STUB_RECORD } from "./fixtures/claudeStubNames.ts"

const scratch = scratchDirectories("claude-role-resume-")
afterEach(closeStartedRoles)

test("a restart of the same session resumes it with --resume", async () => {
  const recordPath = join(await realpath(await scratch()), "resume.json")
  const { spec, role, root } = await startStub(scratch, { [STUB_RECORD]: recordPath })
  await runTurn(role, "admission-1", "remember")
  await within(role.close(CLOSE_GRACE_MS), "close")
  await persistTranscript(join(root, "home"), spec.sessionId)
  const executable = await writeClaudeLauncher(root)
  const again = createRoleProcessFactory(() => stubFlags())(executable)
  await within(
    startRole(again, { ...spec, env: { ...spec.env, [STUB_RECORD]: recordPath } }, NO_SIGNAL),
    "restart",
  )
  const launch = await launchRecord(recordPath)
  expect(launch.argv).toContain("--resume")
  expect(launch.argv).not.toContain("--session-id")
  await within(again.close(CLOSE_GRACE_MS), "close")
})

test("a restart before any turn was written starts the session with --session-id, since no transcript exists to resume", async () => {
  const recordPath = join(await realpath(await scratch()), "resume.json")
  const { spec, role, root } = await startStub(scratch, { [STUB_RECORD]: recordPath })
  await within(role.close(CLOSE_GRACE_MS), "close")
  const executable = await writeClaudeLauncher(root)
  const again = createRoleProcessFactory(() => stubFlags())(executable)
  await within(
    startRole(again, { ...spec, env: { ...spec.env, [STUB_RECORD]: recordPath } }, NO_SIGNAL),
    "restart",
  )
  const launch = await launchRecord(recordPath)
  expect(launch.argv).toContain("--session-id")
  expect(launch.argv).not.toContain("--resume")
  await within(again.close(CLOSE_GRACE_MS), "close")
})

test("a first turn Claude never persisted leaves no transcript, so a restart starts a new session", async () => {
  const recordPath = join(await realpath(await scratch()), "resume.json")
  const hang = { [STUB_MODE]: "hang-turn", [STUB_RECORD]: recordPath }
  const { spec, role, root } = await startStub(scratch, hang)
  await within(role.send("admission-1", "remember", NO_SIGNAL), "send")
  const pid = (await within(readPidRecord(spec.stateDir), "pid record"))?.pid ?? 0
  signalProcessGroup(pid, "SIGKILL")
  await within(role.exited, "exit")
  expect(JSON.parse(await readFile(join(spec.stateDir, ROLE_RECORD_FILE), "utf8"))).toEqual({
    sessionId: spec.sessionId,
  })
  const executable = await writeClaudeLauncher(root)
  const again = createRoleProcessFactory(() => stubFlags())(executable)
  await within(startRole(again, { ...spec, env: { ...spec.env, ...hang } }, NO_SIGNAL), "restart")
  const launch = await launchRecord(recordPath)
  expect(launch.argv).toContain("--session-id")
  expect(launch.argv).not.toContain("--resume")
  await within(again.close(CLOSE_GRACE_MS), "close")
})

test("a first turn Claude persisted but never answered resumes its transcript, since --session-id would be refused", async () => {
  const recordPath = join(await realpath(await scratch()), "resume.json")
  const hang = { [STUB_MODE]: "hang-turn", [STUB_RECORD]: recordPath }
  const { spec, role, root } = await startStub(scratch, hang)
  await within(role.send("admission-1", "remember", NO_SIGNAL), "send")
  await persistTranscript(join(root, "home"), spec.sessionId)
  const pid = (await within(readPidRecord(spec.stateDir), "pid record"))?.pid ?? 0
  signalProcessGroup(pid, "SIGKILL")
  await within(role.exited, "exit")
  const executable = await writeClaudeLauncher(root)
  const again = createRoleProcessFactory(() => stubFlags())(executable)
  await within(startRole(again, { ...spec, env: { ...spec.env, ...hang } }, NO_SIGNAL), "restart")
  const launch = await launchRecord(recordPath)
  expect(launch.argv).toContain("--resume")
  expect(launch.argv).not.toContain("--session-id")
  await within(again.close(CLOSE_GRACE_MS), "close")
})

test("an unreadable transcript directory refuses the start before anything is spawned or written", async () => {
  const root = await realpath(await scratch())
  const spec = stubSpec(root, SESSION_ID)
  const projects = join(join(root, "home"), CLAUDE_HOME_DIRECTORY, CLAUDE_PROJECTS_DIRECTORY)
  await mkdir(projects, { recursive: true })
  await chmod(projects, 0)
  try {
    expect(await startRejection(root, spec)).toContain("could not be read")
    expect(existsSync(spec.stateDir)).toBe(false)
  } finally {
    await chmod(projects, PRIVATE_DIRECTORY_MODE)
  }
})

test("a record without its session id is refused as malformed before anything is written", async () => {
  const root = await realpath(await scratch())
  const spec = stubSpec(root, SESSION_ID)
  await mkdir(spec.stateDir, { recursive: true })
  await writeFile(join(spec.stateDir, ROLE_RECORD_FILE), JSON.stringify({ turnSent: true }))
  expect(await startRejection(root, spec)).toBe(`refused: ${ROLE_RECORD_MALFORMED}`)
  expect(await readFile(join(spec.stateDir, ROLE_RECORD_FILE), "utf8")).toBe(
    JSON.stringify({ turnSent: true }),
  )
})
