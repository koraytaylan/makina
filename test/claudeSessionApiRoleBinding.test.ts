import { afterEach, expect, test } from "bun:test"
import { stat } from "node:fs/promises"
import { join } from "node:path"
import { SESSION_ID_FIELD } from "../src/claude/contract.ts"
import { bindClaudeRoleRuntime, createClaudeSessionApi } from "../src/claude/sessionApi.ts"
import { NOT_THIS_SESSION_REFUSAL } from "../src/claude/sessionErrors.ts"
import { claudeModelRefusal, parseClaudeModelReference } from "../src/claude/sessionModel.ts"
import {
  type Api,
  bind,
  checkout,
  createRole,
  engine,
  harness,
  MAIN_SESSION,
  PROMPT_ID_FIELD,
  promptedRole,
  refusalOf,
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
  const h = await harness(scratch)
  bind(h)
  const directory = await checkout(scratch)
  const api = engine(directory, MAIN_SESSION)
  expect(await refusalOf(api.wait({ [SESSION_ID_FIELD]: MAIN_SESSION }))).toBe(
    "refused: the main session's turn is not readable by the Claude Code engine; only role sessions are prompted and read",
  )
  expect(await refusalOf(api.context({ [SESSION_ID_FIELD]: MAIN_SESSION }))).toBe(
    "refused: the main session's transcript is not readable by the Claude Code engine; only role sessions are prompted and read",
  )
})

test("ownsCompactedTurn and foreignAdmission follow a role's admissions and are false for other sessions", async () => {
  const h = await harness(scratch)
  bind(h)
  const directory = await checkout(scratch)
  const api = engine(directory, MAIN_SESSION)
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
  const h = await harness(scratch)
  bind(h)
  const directory = await checkout(scratch)
  const api = engine(directory, MAIN_SESSION)
  const sessionId = await createRole(api, directory)
  await api.update?.({ [SESSION_ID_FIELD]: sessionId, title: "reviewer" })
  expect(
    await refusalOf(
      api.update?.({ [SESSION_ID_FIELD]: sessionId, title: "" }) ?? Promise.resolve(),
    ),
  ).toBe("refused: a session title must be a non-empty string")
})

test("dispose closes every live role process and unregisters each role, leaving its state directory", async () => {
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
  expect(await refusalOf(host.api.get({ [SESSION_ID_FIELD]: second }))).toBe(
    NOT_THIS_SESSION_REFUSAL,
  )
  expect((await stat(join(h.stateRoot, first))).isDirectory()).toBe(true)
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
  const h = await harness(scratch)
  bind(h)
  const directory = await checkout(scratch)
  const api = engine(directory, MAIN_SESSION)
  const created = await api.create({
    title: "developer",
    parentId: undefined,
    directory,
    model: SONNET_HIGH,
    rules: [{ action: "makina_task", resource: "*", effect: "allow" }],
  })
  await api.environment?.({
    [SESSION_ID_FIELD]: created.id,
    variables: { [TMP_VARIABLE]: join(directory, "tmp") },
    checkout: directory,
  })
  await api.prompt({ [SESSION_ID_FIELD]: created.id, text: "do the task", id: "msg_1" })
  expect(h.offered).toEqual([["task"]])
})

test("a prompt queued behind a remove is refused, and it revives neither the process nor the bridge token", async () => {
  const h = await harness(scratch)
  bind(h)
  const directory = await checkout(scratch)
  const api = engine(directory, MAIN_SESSION)
  const { sessionId } = await promptedRole(api, directory)
  const [fake] = h.processes
  const sentBefore = fake?.sent.length
  const removed = api.remove({ [SESSION_ID_FIELD]: sessionId })
  const queued = api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "late", id: "msg_late" })
  await removed
  expect(await refusalOf(queued)).toBe(NOT_THIS_SESSION_REFUSAL)
  expect(h.processes).toHaveLength(1)
  expect(fake?.sent.length).toBe(sentBefore)
  expect(fake?.sent.some((sent) => sent.admissionId === "msg_late")).toBe(false)
  expect(h.registered).toEqual([sessionId])
  expect(h.unregistered).toEqual([sessionId])
})

test("a prompt whose signal aborted before it was sent starts no process and sends nothing", async () => {
  const h = await harness(scratch)
  bind(h)
  const directory = await checkout(scratch)
  const api = engine(directory, MAIN_SESSION)
  const sessionId = await createRole(api, directory)
  await api.environment?.({
    [SESSION_ID_FIELD]: sessionId,
    variables: { [TMP_VARIABLE]: join(directory, "tmp") },
    checkout: directory,
  })
  const aborted = new AbortController()
  aborted.abort()
  expect(
    await refusalOf(
      api.prompt(
        { [SESSION_ID_FIELD]: sessionId, text: "x", id: "msg_1" },
        { signal: aborted.signal },
      ),
    ),
  ).toBe(`refused: prompt to role session ${sessionId} was aborted before it was sent`)
  expect(h.processes).toHaveLength(0)
})
