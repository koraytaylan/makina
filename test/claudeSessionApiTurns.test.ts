import { afterEach, expect, test } from "bun:test"
import { join } from "node:path"
import { SESSION_ID_FIELD } from "../src/claude/contract.ts"
import { ROLE_PERMISSION_MODE } from "../src/claude/roleSession.ts"
import { NOT_THIS_SESSION_REFUSAL } from "../src/claude/sessionErrors.ts"
import { errorMessage } from "../src/errorMessage.ts"
import { isRecoverableRoleSession } from "../src/factoryContext.ts"
import type { TranscriptMessage } from "../src/sessionShapes.ts"
import { isSessionLostError, SessionLostError } from "../src/sessions.ts"
import { failureOf } from "./claudeRoleLifecycleFixtures.ts"
import {
  assistant,
  boundSession,
  checkout,
  createRole,
  engine,
  environmentedRole,
  harness,
  MAIN_SESSION,
  promptedRole,
  refusalOf,
  TURN_TOKENS,
  turn,
  UNKNOWN_SESSION,
  unbindHarnessRuntime,
} from "./claudeSessionApiHarness.ts"
import { TMP_VARIABLE } from "./env.ts"
import { scratchDirectories } from "./execution.ts"
import { pollUntil, settled, within } from "./timing.ts"

const scratch = scratchDirectories("claude-session-api-")
const POLL_BUDGET = { attempts: 200, intervalMs: 5 }
/** How long a prompt behind a pending restart is observed before the test releases the restart. */
const RESTART_SETTLE_MS = 50
afterEach(unbindHarnessRuntime)

test("a repeated admission of a confirmed id is not resent, and a second turn waits for the running one", async () => {
  const { h, directory, api } = await boundSession(scratch)
  const { sessionId, admissionId } = await promptedRole(api, directory)
  await api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "do the task", id: admissionId })
  expect(h.processes[0]?.sent).toHaveLength(1)
  expect(
    await refusalOf(api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "next", id: "msg_2" })),
  ).toBe(
    `refused: role session ${sessionId} is still running a turn; prompt it after the turn settles`,
  )
  expect(h.processes[0]?.sent).toHaveLength(1)
})

test("a prompt with attachments, or to an unknown session, is refused and sends nothing", async () => {
  const { h, directory, api } = await boundSession(scratch)
  const { sessionId } = await promptedRole(api, directory)
  expect(
    await refusalOf(
      api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "x", id: "msg_9", files: [{ path: "a" }] }),
    ),
  ).toBe("refused: the Claude Code engine does not forward prompt attachments")
  expect(await refusalOf(api.prompt({ [SESSION_ID_FIELD]: UNKNOWN_SESSION, text: "x" }))).toBe(
    NOT_THIS_SESSION_REFUSAL,
  )
  expect(h.processes[0]?.sent).toHaveLength(1)
})

test("a prompt without a bound runtime is refused, since no process can be started", async () => {
  const h = await harness(scratch)
  const directory = await checkout(scratch)
  const api = engine(directory, MAIN_SESSION)
  const sessionId = await environmentedRole(api, directory)
  expect(
    await refusalOf(api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" })),
  ).toBe("refused: the Claude Code role runtime is not running, so role sessions cannot be driven")
  expect(h.processes).toHaveLength(0)
})

test("a start that fails closes its process, reports the failure and leaves the turn unadmitted", async () => {
  const { h, directory, api } = await boundSession(scratch)
  const sessionId = await environmentedRole(api, directory)
  h.failNextStart(new Error("spawn EACCES"))
  expect(
    await refusalOf(api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" })),
  ).toBe("spawn EACCES")
  expect(h.processes[0]?.closes).toBe(1)
  expect(h.processes[0]?.sent).toHaveLength(0)
  expect(await api.context({ [SESSION_ID_FIELD]: sessionId })).toEqual([])
  await api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" })
  expect(h.processes).toHaveLength(2)
  expect(h.processes[1]?.sent).toEqual([{ admissionId: "msg_1", text: "go" }])
})

test("wait settles the turn and context carries the reply, its tokens and the idle outcome", async () => {
  const { h, directory, api } = await boundSession(scratch)
  const { sessionId, admissionId } = await promptedRole(api, directory)
  const [fake] = h.processes
  const waiting = api.wait({ [SESSION_ID_FIELD]: sessionId })
  fake?.emit(assistant("m1", "ALPHA", "tool_use"))
  fake?.emit(assistant("m2", "DONE"))
  fake?.emit(turn(admissionId))
  await waiting
  expect(await api.context({ [SESSION_ID_FIELD]: sessionId })).toEqual([
    { type: "user", id: admissionId, text: "do the task" },
    {
      type: "assistant",
      id: "m1",
      text: "ALPHA",
      model: "claude-sonnet-5",
      finish: "tool-calls",
    },
    {
      type: "assistant",
      id: "m2",
      text: "DONE",
      model: "claude-sonnet-5",
      finish: "stop",
      tokens: TURN_TOKENS,
    },
    { type: "idle", id: admissionId, outcome: "succeeded", error: undefined },
  ])
})

test("a turn that produced no reply carries its tokens on a usage-only message, and a compaction is a message", async () => {
  const { h, directory, api } = await boundSession(scratch)
  const { sessionId, admissionId } = await promptedRole(api, directory)
  const [fake] = h.processes
  fake?.emit({ kind: "compaction", eventId: "c1", trigger: "auto", preTokens: 900 })
  fake?.emit({ ...turn(admissionId, "failed"), error: "provider overloaded" })
  await api.wait({ [SESSION_ID_FIELD]: sessionId })
  expect(await api.context({ [SESSION_ID_FIELD]: sessionId })).toEqual([
    { type: "user", id: admissionId, text: "do the task" },
    { type: "compaction", id: "c1", status: "completed" },
    {
      type: "assistant",
      id: `${admissionId}:usage`,
      text: "",
      finish: "error",
      error: "provider overloaded",
      tokens: TURN_TOKENS,
    },
    { type: "idle", id: admissionId, outcome: "failed", error: "provider overloaded" },
  ])
})

test("a turn event that names another admission fails closed rather than misattributing the transcript", async () => {
  const { h, directory, api } = await boundSession(scratch)
  const { sessionId, admissionId } = await promptedRole(api, directory)
  h.processes[0]?.emit(turn("msg_other"))
  expect(await refusalOf(api.context({ [SESSION_ID_FIELD]: sessionId }))).toBe(
    `role turn msg_other was reported inside the events of admission ${admissionId}`,
  )
})

test("a process that exits before its turn finishes loses the turn as a lost session, which the core retries afresh", async () => {
  const { h, directory, api } = await boundSession(scratch)
  const { sessionId, admissionId } = await promptedRole(api, directory)
  const waiting = failureOf(api.wait({ [SESSION_ID_FIELD]: sessionId }))
  h.processes[0]?.exit(1)
  const failure = await waiting
  expect(failure).toBeInstanceOf(SessionLostError)
  expect(isSessionLostError(failure)).toBe(true)
  expect(isRecoverableRoleSession(failure)).toBe(true)
  expect(errorMessage(failure)).toBe(
    `refused: role session ${sessionId} exited before its turn finished: role process exited with code 1 before its turn result`,
  )
  expect(await api.context({ [SESSION_ID_FIELD]: sessionId })).toEqual([
    { type: "user", id: admissionId, text: "do the task" },
    {
      type: "idle",
      id: admissionId,
      outcome: "failed",
      error: "role process exited with code 1 before its turn result",
    },
  ])
})

test("a process failure that loses its turn names that failure in the lost-session refusal", async () => {
  const { h, directory, api } = await boundSession(scratch)
  const { sessionId, admissionId } = await promptedRole(api, directory)
  const waiting = failureOf(api.wait({ [SESSION_ID_FIELD]: sessionId }))
  h.processes[0]?.emit({
    ...turn(admissionId, "failed"),
    error: `role init reports permission mode default, not ${ROLE_PERMISSION_MODE}`,
    lostToExit: true,
  })
  const failure = await waiting
  expect(failure).toBeInstanceOf(SessionLostError)
  expect(errorMessage(failure)).toBe(
    `refused: role session ${sessionId} exited before its turn finished: role init reports permission mode default, not ${ROLE_PERMISSION_MODE}`,
  )
})

test("a wait that starts after the process exited under its turn still loses the turn", async () => {
  const { h, directory, api } = await boundSession(scratch)
  const { sessionId } = await promptedRole(api, directory)
  h.processes[0]?.exit(1)
  const failure = await failureOf(api.wait({ [SESSION_ID_FIELD]: sessionId }))
  expect(failure).toBeInstanceOf(SessionLostError)
  expect(isRecoverableRoleSession(failure)).toBe(true)
})

test("a stop that lands while the process starts cancels the prompt before its turn is sent", async () => {
  const { h, directory, api } = await boundSession(scratch)
  const sessionId = await createRole(api, directory)
  await api.environment?.({
    [SESSION_ID_FIELD]: sessionId,
    variables: { [TMP_VARIABLE]: join(directory, "tmp") },
    checkout: directory,
  })
  let openGate: () => void = () => undefined
  h.gateNextStart(
    new Promise<void>((resolve) => {
      openGate = resolve
    }),
  )
  const controller = new AbortController()
  const prompted = api.prompt(
    { [SESSION_ID_FIELD]: sessionId, text: "do the task", id: "msg_1" },
    { signal: controller.signal },
  )
  expect(await pollUntil(() => h.processes.length === 1, POLL_BUDGET)).toBe(true)
  controller.abort(new Error("stop while starting"))
  openGate()
  await expect(within(prompted, "prompt")).rejects.toThrow("stop while starting")
  expect(h.processes[0]?.sent).toEqual([])
})

test("a role whose process exited between turns restarts it with the next prompt and keeps both transcripts", async () => {
  const { h, directory, api } = await boundSession(scratch)
  const { sessionId, admissionId } = await promptedRole(api, directory)
  h.processes[0]?.emit(turn(admissionId))
  await api.wait({ [SESSION_ID_FIELD]: sessionId })
  h.processes[0]?.exit(0)
  await api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "second", id: "msg_2" })
  expect(h.processes).toHaveLength(2)
  expect(h.processes[1]?.started[0]?.sessionId).toBe(sessionId)
  h.processes[1]?.emit(turn("msg_2"))
  await api.wait({ [SESSION_ID_FIELD]: sessionId })
  const messages = (await api.context({ [SESSION_ID_FIELD]: sessionId })) as TranscriptMessage[]
  expect(messages.map((message) => message.type)).toEqual([
    "user",
    "assistant",
    "idle",
    "user",
    "assistant",
    "idle",
  ])
})

test("a prompt's signal bounds its turn write, so an abort fails the stalled process closed and the restart takes the next prompt", async () => {
  const { h, directory, api } = await boundSession(scratch)
  const { sessionId, admissionId } = await promptedRole(api, directory)
  h.processes[0]?.emit(turn(admissionId))
  await api.wait({ [SESSION_ID_FIELD]: sessionId })
  const [role] = h.processes
  if (role === undefined) {
    throw new Error("the role has no process")
  }
  role.stallSends = true
  const caller = new AbortController()
  const reason = new Error("the caller gave up on the prompt")
  const stalled = api.prompt(
    { [SESSION_ID_FIELD]: sessionId, text: "stalled", id: "msg_2" },
    { signal: caller.signal },
  )
  // The role's first turn was sent before, so the stalled write is its second send.
  expect(await pollUntil(() => role.sendSignals.length === 2, POLL_BUDGET)).toBe(true)
  expect(role.sendSignals[1]?.aborted).toBe(false)
  caller.abort(reason)
  await expect(stalled).rejects.toBe(reason)
  expect(role.sendSignals[1]?.aborted).toBe(true)
  await api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "after", id: "msg_3" })
  expect(role.sent.map((sent) => sent.admissionId)).toEqual([admissionId])
  expect(h.processes).toHaveLength(2)
  expect(h.processes[1]?.sent.map((sent) => sent.admissionId)).toEqual(["msg_3"])
})

test("a prompt right after the role's process exits waits for the restart to start, instead of refusing", async () => {
  const { h, directory, api } = await boundSession(scratch)
  const { sessionId, admissionId } = await promptedRole(api, directory)
  h.processes[0]?.emit(turn(admissionId))
  await api.wait({ [SESSION_ID_FIELD]: sessionId })
  const restartStart = Promise.withResolvers<void>()
  h.gateNextStart(restartStart.promise)
  h.processes[0]?.exit(0)
  const prompt = api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "second", id: "msg_2" })
  // The restart's start is still pending, so the prompt waits rather than settling with a refusal.
  expect(await settled(prompt, RESTART_SETTLE_MS)).toBe(false)
  expect(h.processes).toHaveLength(2)
  restartStart.resolve()
  await within(prompt, "the prompt behind the restart")
  expect(h.processes[1]?.sent.map((sent) => sent.admissionId)).toEqual(["msg_2"])
})
