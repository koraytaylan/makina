import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { SESSION_ID_FIELD } from "../src/claude/contract.ts"
import { OWNER_RECORD_FILE } from "../src/claude/roleStateOwner.ts"
import { createClaudeSessionApi } from "../src/claude/sessionApi.ts"
import { NOT_THIS_SESSION_REFUSAL } from "../src/claude/sessionErrors.ts"
import { claudeModelRefusal, parseClaudeModelReference } from "../src/claude/sessionModel.ts"
import { bindClaudeRoleRuntime } from "../src/claude/sessionRuntime.ts"
import {
  type Api,
  bind,
  boundSession,
  checkout,
  createRole,
  engine,
  environmentedRole,
  failureTextOf,
  harness,
  MAIN_SESSION,
  PROMPT_ID_FIELD,
  promptedRole,
  SONNET_HIGH,
  turn,
  UNKNOWN_SESSION,
  unbindHarnessRuntime,
} from "./claudeSessionApiHarness.ts"
import { TMP_VARIABLE } from "./env.ts"
import { scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("claude-session-api-")
afterEach(unbindHarnessRuntime)

test("the main session's turn and transcript are refused, since only role sessions are read", async () => {
  const { api } = await boundSession(scratch)
  expect(await failureTextOf(api.wait({ [SESSION_ID_FIELD]: MAIN_SESSION }))).toBe(
    "refused: the main session's turn is not readable by Claude Code; only role sessions are prompted and read",
  )
  expect(await failureTextOf(api.context({ [SESSION_ID_FIELD]: MAIN_SESSION }))).toBe(
    "refused: the main session's transcript is not readable by Claude Code; only role sessions are prompted and read",
  )
})

test("ownsCompactedTurn and foreignAdmission follow a role's admissions and are false for other sessions", async () => {
  const { h, directory, api } = await boundSession(scratch)
  const { sessionId, admissionId } = await promptedRole(api, directory)
  expect(
    api.ownsCompactedTurn?.({ [SESSION_ID_FIELD]: sessionId, [PROMPT_ID_FIELD]: admissionId }),
  ).toBe(true)
  expect(
    api.foreignAdmission?.({ [SESSION_ID_FIELD]: sessionId, [PROMPT_ID_FIELD]: admissionId }),
  ).toBe(false)
  h.processes[0]?.emit(turn(admissionId))
  await api.wait({ [SESSION_ID_FIELD]: sessionId })
  await api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "next", id: "msg_2" })
  expect(
    api.ownsCompactedTurn?.({ [SESSION_ID_FIELD]: sessionId, [PROMPT_ID_FIELD]: admissionId }),
  ).toBe(false)
  expect(
    api.foreignAdmission?.({ [SESSION_ID_FIELD]: sessionId, [PROMPT_ID_FIELD]: admissionId }),
  ).toBe(true)
  expect(
    api.ownsCompactedTurn?.({
      [SESSION_ID_FIELD]: UNKNOWN_SESSION,
      [PROMPT_ID_FIELD]: admissionId,
    }),
  ).toBe(false)
  expect(
    api.foreignAdmission?.({ [SESSION_ID_FIELD]: UNKNOWN_SESSION, [PROMPT_ID_FIELD]: admissionId }),
  ).toBe(false)
})

test("update retitles a role that get then reports, and refuses an empty title without changing it", async () => {
  const { directory, api } = await boundSession(scratch)
  const sessionId = await createRole(api, directory)
  await api.update?.({ [SESSION_ID_FIELD]: sessionId, title: "reviewer" })
  expect(
    await failureTextOf(
      api.update?.({ [SESSION_ID_FIELD]: sessionId, title: "" }) ?? Promise.resolve(),
    ),
  ).toBe("refused: a session title must be a non-empty string")
})

test("dispose closes every live role process, unregisters each role and removes its state directory", async () => {
  const h = await harness(scratch)
  bind(h)
  const directory = await checkout(scratch)
  const host = createClaudeSessionApi({ sessionId: MAIN_SESSION, projectDir: directory })
  const first = await createRole(host.api as Api, directory)
  const second = await createRole(host.api as Api, directory)
  await host.api.environment?.({
    [SESSION_ID_FIELD]: first,
    variables: { [TMP_VARIABLE]: "/x" },
    checkout: directory,
  })
  await host.api.prompt({ [SESSION_ID_FIELD]: first, text: "go", id: "msg_1" })
  await host.dispose()
  expect(h.processes[0]?.closes).toBe(1)
  expect(h.unregistered).toEqual([first])
  expect(await failureTextOf(host.api.get({ [SESSION_ID_FIELD]: second }))).toBe(
    NOT_THIS_SESSION_REFUSAL,
  )
  expect(existsSync(join(h.stateRoot, first))).toBe(false)
})

test("dispose keeps the state directory of a role whose close failed, with its owner record, so a later engine still reaps its process", async () => {
  const h = await harness(scratch)
  bind(h)
  const directory = await checkout(scratch)
  const host = createClaudeSessionApi({ sessionId: MAIN_SESSION, projectDir: directory })
  const sessionId = await createRole(host.api as Api, directory)
  await host.api.environment?.({
    [SESSION_ID_FIELD]: sessionId,
    variables: { [TMP_VARIABLE]: "/x" },
    checkout: directory,
  })
  await host.api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" })
  const [process] = h.processes
  if (process !== undefined) {
    process.failClose = new Error("close failed")
  }
  await expect(host.dispose()).rejects.toThrow("close failed")
  expect(existsSync(join(h.stateRoot, sessionId, OWNER_RECORD_FILE))).toBe(true)
})

test("bindClaudeRoleRuntime unbinds only the runtime it bound, so a successor is never cleared", async () => {
  const first = await harness(scratch)
  const second = await harness(scratch)
  const unbindFirst = bindClaudeRoleRuntime(first.runtime)
  const unbindSecond = bindClaudeRoleRuntime(second.runtime)
  unbindFirst()
  try {
    const directory = await checkout(scratch)
    const api = engine(directory, MAIN_SESSION)
    await promptedRole(api, directory)
    expect(second.processes).toHaveLength(1)
    expect(first.processes).toHaveLength(0)
  } finally {
    unbindSecond()
  }
})

test("model references are parsed only as <model>#<effort> with a named effort", () => {
  expect(parseClaudeModelReference("opus#max")).toEqual({ model: "opus", effort: "max" })
  expect(parseClaudeModelReference("sonnet")).toBeUndefined()
  expect(parseClaudeModelReference("sonnet#turbo")).toBeUndefined()
  expect(parseClaudeModelReference("gpt-4o#high")).toBeUndefined()
  expect(claudeModelRefusal("sonnet")).toContain("Claude Code model reference")
})

test("a role is offered only the bridge tools its rules allow", async () => {
  const { h, directory, api } = await boundSession(scratch)
  const created = await api.create({
    title: "developer",
    parentId: undefined,
    directory,
    model: SONNET_HIGH,
    rules: [{ action: "makina_verify", resource: "*", effect: "allow" }],
  })
  await api.environment?.({
    [SESSION_ID_FIELD]: created.id,
    variables: { [TMP_VARIABLE]: join(directory, "tmp") },
    checkout: directory,
  })
  await api.prompt({ [SESSION_ID_FIELD]: created.id, text: "do the task", id: "msg_1" })
  expect(h.offered).toEqual([["verify"]])
})

test("a prompt queued behind a remove is refused, and it revives neither the process nor the bridge token", async () => {
  const { h, directory, api } = await boundSession(scratch)
  const { sessionId } = await promptedRole(api, directory)
  const [fake] = h.processes
  const sentBefore = fake?.sent.length
  const removed = api.remove({ [SESSION_ID_FIELD]: sessionId })
  const queued = api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "late", id: "msg_late" })
  await removed
  expect(await failureTextOf(queued)).toBe(NOT_THIS_SESSION_REFUSAL)
  expect(h.processes).toHaveLength(1)
  expect(fake?.sent.length).toBe(sentBefore)
  expect(fake?.sent.some((sent) => sent.admissionId === "msg_late")).toBe(false)
  expect(h.registered).toEqual([sessionId])
  expect(h.unregistered).toEqual([sessionId])
})

test("a prompt whose signal aborted before it was sent starts no process and sends nothing", async () => {
  const { h, directory, api } = await boundSession(scratch)
  const sessionId = await environmentedRole(api, directory, join(directory, "tmp"))
  const aborted = new AbortController()
  aborted.abort()
  expect(
    await failureTextOf(
      api.prompt(
        { [SESSION_ID_FIELD]: sessionId, text: "x", id: "msg_1" },
        { signal: aborted.signal },
      ),
    ),
  ).toBe("refused: prompt to a role session was aborted before it was sent")
  expect(h.processes).toHaveLength(0)
})
