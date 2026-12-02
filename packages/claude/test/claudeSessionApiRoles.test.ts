import { afterEach, expect, test } from "bun:test"
import { stat } from "node:fs/promises"
import { join } from "node:path"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { TURN_INTERRUPTED_MESSAGE } from "@makina/core/sessions.ts"
import { TMP_VARIABLE } from "@makina/core/test/env.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import { encodedByteLength } from "../src/bridgeGuards.ts"
import { MAX_PAYLOAD_BYTES } from "../src/bridgeProtocol.ts"
import { SESSION_ID_FIELD } from "../src/contract.ts"
import { NOT_THIS_SESSION_REFUSAL } from "../src/sessionErrors.ts"
import { failureOf, POLL } from "./claudeRoleLifecycleFixtures.ts"
import {
  boundSession,
  CLEAR_TEST_TIMEOUT_MS,
  createRole,
  environmentedRole,
  failureTextOf,
  MAIN_SESSION,
  promptedRole,
  turn,
  UNKNOWN_SESSION,
  unbindHarnessRuntime,
} from "./claudeSessionApiHarness.ts"

const scratch = scratchDirectories("claude-session-api-")
afterEach(unbindHarnessRuntime)

test("interrupt reaches the live process and is a no-op for a role that has no process yet", async () => {
  const { h, directory, api } = await boundSession(scratch)
  const sessionId = await createRole(api, directory)
  await api.interrupt?.({ [SESSION_ID_FIELD]: sessionId, resume: false })
  expect(h.processes).toHaveLength(0)
  await api.environment?.({
    [SESSION_ID_FIELD]: sessionId,
    variables: { [TMP_VARIABLE]: "/x" },
    checkout: directory,
  })
  await api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" })
  await api.interrupt?.({ [SESSION_ID_FIELD]: sessionId, resume: false })
  expect(h.processes[0]?.interruptCalls).toBe(1)
  expect(
    await failureTextOf(
      api.interrupt?.({ [SESSION_ID_FIELD]: MAIN_SESSION, resume: false }) ?? Promise.resolve(),
    ),
  ).toBe("refused: the main session's turn is interrupted through the mod, not Claude Code")
})

test("interrupt is a no-op for a role whose start failed before its process was started", async () => {
  const { h, directory, api } = await boundSession(scratch)
  const sessionId = await environmentedRole(api, directory)
  h.failNextStart(new Error("role start was aborted before any process was spawned"))
  await failureTextOf(api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" }))
  await api.interrupt?.({ [SESSION_ID_FIELD]: sessionId, resume: false })
  expect(h.processes[0]?.interruptCalls).toBe(0)
})

test("an interrupt of a role whose process is still starting cancels the start, and its turn reports as interrupted", async () => {
  const { h, directory, api } = await boundSession(scratch)
  const sessionId = await environmentedRole(api, directory)
  let openStart: () => void = () => undefined
  h.gateNextStart(
    new Promise<void>((resolve) => {
      openStart = resolve
    }),
  )
  const prompting = api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" })
  await pollUntil(() => h.processes.length === 1, POLL)
  await api.interrupt?.({ [SESSION_ID_FIELD]: sessionId, resume: false })
  // The starting process would refuse an interrupt, so the start is cancelled instead of interrupted.
  expect(h.processes[0]?.interruptCalls).toBe(0)
  openStart()
  await expect(prompting).rejects.toThrow(TURN_INTERRUPTED_MESSAGE)
})

test(
  "clearEnvironment refuses while the turn still runs, keeps the environment and state, and clears both once the role stopped",
  async () => {
    const { h, directory, api } = await boundSession(scratch)
    const { sessionId, admissionId } = await promptedRole(api, directory)
    const stateDir = join(h.stateRoot, sessionId)
    expect(
      errorMessage(
        await failureOf(
          api.clearEnvironment?.({ [SESSION_ID_FIELD]: sessionId }) ?? Promise.resolve(),
          CLEAR_TEST_TIMEOUT_MS,
        ),
      ),
    ).toBe(
      "refused: a role session is still running its turn; interrupt it before clearing its environment",
    )
    expect(
      await failureTextOf(api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "x", id: "msg_2" })),
    ).toContain("still running a turn")
    expect((await stat(stateDir)).isDirectory()).toBe(true)
    h.processes[0]?.emit(turn(admissionId))
    await api.clearEnvironment?.({ [SESSION_ID_FIELD]: sessionId })
    expect(h.processes[0]?.closes).toBe(1)
    expect(await failureTextOf(stat(stateDir))).toContain("ENOENT")
    // The finished role stays for inspection.
    expect(await api.get({ [SESSION_ID_FIELD]: sessionId })).toBeDefined()
    expect(
      await failureTextOf(api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "x", id: "msg_2" })),
    ).toBe("refused: a role session has no environment; set it before prompting the role")
  },
  CLEAR_TEST_TIMEOUT_MS,
)

test("a failed close during clearEnvironment is reported and keeps the role's state directory", async () => {
  const { h, directory, api } = await boundSession(scratch)
  const { sessionId, admissionId } = await promptedRole(api, directory)
  const [fake] = h.processes
  fake?.emit(turn(admissionId))
  if (fake !== undefined) {
    fake.failClose = new Error("close boom")
  }
  const message = await failureTextOf(
    api.clearEnvironment?.({ [SESSION_ID_FIELD]: sessionId }) ?? Promise.resolve(),
  )
  expect(message).toContain("close failed: close boom")
  expect((await stat(join(h.stateRoot, sessionId))).isDirectory()).toBe(true)
})

test("remove closes the role, drops its bridge token and state directory, and a second remove does nothing", async () => {
  const { h, directory, api } = await boundSession(scratch)
  const { sessionId } = await promptedRole(api, directory)
  const stateDir = join(h.stateRoot, sessionId)
  await api.remove({ [SESSION_ID_FIELD]: sessionId })
  expect(h.processes[0]?.closes).toBe(1)
  expect(h.unregistered).toEqual([sessionId])
  expect(await failureTextOf(stat(stateDir))).toContain("ENOENT")
  expect(await failureTextOf(api.get({ [SESSION_ID_FIELD]: sessionId }))).toBe(
    NOT_THIS_SESSION_REFUSAL,
  )
  await api.remove({ [SESSION_ID_FIELD]: sessionId })
  expect(h.unregistered).toEqual([sessionId])
})

test("a failed close during remove is reported, the role stays mapped for a retried removal, and the retry forgets it", async () => {
  const { h, directory, api } = await boundSession(scratch)
  const { sessionId } = await promptedRole(api, directory)
  const [fake] = h.processes
  if (fake !== undefined) {
    fake.failClose = new Error("close boom")
  }
  const message = await failureTextOf(api.remove({ [SESSION_ID_FIELD]: sessionId }))
  expect(message).toContain("close failed: close boom")
  expect(h.unregistered).toEqual([sessionId])
  expect(await api.get({ [SESSION_ID_FIELD]: sessionId })).toBeDefined()
  if (fake !== undefined) {
    fake.failClose = undefined
  }
  await api.remove({ [SESSION_ID_FIELD]: sessionId })
  expect(await failureTextOf(api.get({ [SESSION_ID_FIELD]: sessionId }))).toBe(
    NOT_THIS_SESSION_REFUSAL,
  )
})

test("synthetic notices are published for the main session and its roles, and refused for any other session", async () => {
  const { h, directory, api } = await boundSession(scratch)
  const { sessionId } = await promptedRole(api, directory)
  await api.synthetic?.({
    [SESSION_ID_FIELD]: MAIN_SESSION,
    text: "milestone",
    description: "milestone",
    metadata: { stage: "started" },
    delivery: "steer",
    resume: false,
  })
  await api.synthetic?.({ [SESSION_ID_FIELD]: sessionId, text: "role note" })
  expect(h.published).toEqual([
    { kind: "notice", text: "milestone" },
    { kind: "notice", text: "role note" },
  ])
  expect(
    await failureTextOf(
      api.synthetic?.({ [SESSION_ID_FIELD]: UNKNOWN_SESSION, text: "x" }) ?? Promise.resolve(),
    ),
  ).toBe(NOT_THIS_SESSION_REFUSAL)
  expect(h.published).toHaveLength(2)
})

test("a main-session prompt is published to the mod, and one over the bridge bound is shortened to fit, never refused", async () => {
  const { h, api } = await boundSession(scratch)
  await api.prompt({ [SESSION_ID_FIELD]: MAIN_SESSION, text: "report", delivery: "queue" })
  expect(h.published).toEqual([{ kind: "report", text: "report" }])
  const oversized = "x".repeat(MAX_PAYLOAD_BYTES)
  await api.prompt({ [SESSION_ID_FIELD]: MAIN_SESSION, text: oversized })
  expect(h.published).toHaveLength(2)
  const [, shortened] = h.published
  expect(shortened?.kind).toBe("report")
  expect(shortened && encodedByteLength(shortened)).toBeLessThanOrEqual(MAX_PAYLOAD_BYTES)
  expect(shortened?.kind === "report" && shortened.text).toContain("characters omitted")
})
