import { afterEach, expect, test } from "bun:test"
import { stat } from "node:fs/promises"
import { join } from "node:path"
import { MAX_PAYLOAD_BYTES } from "../src/claude/bridgeProtocol.ts"
import { SESSION_ID_FIELD } from "../src/claude/contract.ts"
import { NOT_THIS_SESSION_REFUSAL } from "../src/claude/sessionErrors.ts"
import { errorMessage } from "../src/errorMessage.ts"
import { failureOf, POLL } from "./claudeRoleLifecycleFixtures.ts"
import {
  bind,
  CLEAR_TEST_TIMEOUT_MS,
  checkout,
  createRole,
  engine,
  environmentedRole,
  harness,
  MAIN_SESSION,
  promptedRole,
  refusalOf,
  turn,
  UNKNOWN_SESSION,
  unbindHarnessRuntime,
} from "./claudeSessionApiHarness.ts"
import { TMP_VARIABLE } from "./env.ts"
import { scratchDirectories } from "./execution.ts"
import { pollUntil } from "./timing.ts"

const scratch = scratchDirectories("claude-session-api-")
afterEach(unbindHarnessRuntime)

test("interrupt reaches the live process and is a no-op for a role that has no process yet", async () => {
  const h = await harness(scratch)
  bind(h)
  const directory = await checkout(scratch)
  const api = engine(directory, MAIN_SESSION)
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
    await refusalOf(
      api.interrupt?.({ [SESSION_ID_FIELD]: MAIN_SESSION, resume: false }) ?? Promise.resolve(),
    ),
  ).toBe("refused: the main session's turn is interrupted through the mod, not the engine")
})

test("interrupt is a no-op for a role whose start failed before its process was started", async () => {
  const h = await harness(scratch)
  bind(h)
  const directory = await checkout(scratch)
  const api = engine(directory, MAIN_SESSION)
  const sessionId = await environmentedRole(api, directory)
  h.failNextStart(new Error("role start was aborted before any process was spawned"))
  await refusalOf(api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" }))
  await api.interrupt?.({ [SESSION_ID_FIELD]: sessionId, resume: false })
  expect(h.processes[0]?.interruptCalls).toBe(0)
})

test("interrupt reaches a role whose process is still starting", async () => {
  const h = await harness(scratch)
  bind(h)
  const directory = await checkout(scratch)
  const api = engine(directory, MAIN_SESSION)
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
  expect(h.processes[0]?.interruptCalls).toBe(1)
  openStart()
  await prompting
})

test(
  "clearEnvironment refuses while the turn still runs, keeps the environment, and clears it once the role stopped",
  async () => {
    const h = await harness(scratch)
    bind(h)
    const directory = await checkout(scratch)
    const api = engine(directory, MAIN_SESSION)
    const { sessionId, admissionId } = await promptedRole(api, directory)
    expect(
      errorMessage(
        await failureOf(
          api.clearEnvironment?.({ [SESSION_ID_FIELD]: sessionId }) ?? Promise.resolve(),
          CLEAR_TEST_TIMEOUT_MS,
        ),
      ),
    ).toBe(
      `refused: role session ${sessionId} is still running its turn; interrupt it before clearing its environment`,
    )
    expect(
      await refusalOf(api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "x", id: "msg_2" })),
    ).toContain("still running a turn")
    h.processes[0]?.emit(turn(admissionId))
    await api.clearEnvironment?.({ [SESSION_ID_FIELD]: sessionId })
    expect(h.processes[0]?.closes).toBe(1)
    expect(
      await refusalOf(api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "x", id: "msg_2" })),
    ).toBe(
      `refused: role session ${sessionId} has no environment; set it before prompting the role`,
    )
  },
  CLEAR_TEST_TIMEOUT_MS,
)

test("remove closes the role, drops its bridge token and state directory, and a second remove does nothing", async () => {
  const h = await harness(scratch)
  bind(h)
  const directory = await checkout(scratch)
  const api = engine(directory, MAIN_SESSION)
  const { sessionId } = await promptedRole(api, directory)
  const stateDir = join(h.stateRoot, sessionId)
  await api.remove({ [SESSION_ID_FIELD]: sessionId })
  expect(h.processes[0]?.closes).toBe(1)
  expect(h.unregistered).toEqual([sessionId])
  expect(await refusalOf(stat(stateDir))).toContain("ENOENT")
  expect(await refusalOf(api.get({ [SESSION_ID_FIELD]: sessionId }))).toBe(NOT_THIS_SESSION_REFUSAL)
  await api.remove({ [SESSION_ID_FIELD]: sessionId })
  expect(h.unregistered).toEqual([sessionId])
})

test("a failed close during remove is reported, and the role is still forgotten and unregistered", async () => {
  const h = await harness(scratch)
  bind(h)
  const directory = await checkout(scratch)
  const api = engine(directory, MAIN_SESSION)
  const { sessionId } = await promptedRole(api, directory)
  const [fake] = h.processes
  if (fake !== undefined) {
    fake.failClose = new Error("close boom")
  }
  const message = await refusalOf(api.remove({ [SESSION_ID_FIELD]: sessionId }))
  expect(message).toContain("close failed: close boom")
  expect(h.unregistered).toEqual([sessionId])
  expect(await refusalOf(api.get({ [SESSION_ID_FIELD]: sessionId }))).toBe(NOT_THIS_SESSION_REFUSAL)
})

test("synthetic notices are published for the main session and its roles, and refused for any other session", async () => {
  const h = await harness(scratch)
  bind(h)
  const directory = await checkout(scratch)
  const api = engine(directory, MAIN_SESSION)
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
    await refusalOf(
      api.synthetic?.({ [SESSION_ID_FIELD]: UNKNOWN_SESSION, text: "x" }) ?? Promise.resolve(),
    ),
  ).toBe(NOT_THIS_SESSION_REFUSAL)
  expect(h.published).toHaveLength(2)
})

test("a main-session prompt is published to the mod, and a payload over the bridge bound is refused unpublished", async () => {
  const h = await harness(scratch)
  bind(h)
  const directory = await checkout(scratch)
  const api = engine(directory, MAIN_SESSION)
  await api.prompt({ [SESSION_ID_FIELD]: MAIN_SESSION, text: "report", delivery: "queue" })
  expect(h.published).toEqual([{ kind: "report", text: "report" }])
  const oversized = "x".repeat(MAX_PAYLOAD_BYTES)
  const message = await refusalOf(api.prompt({ [SESSION_ID_FIELD]: MAIN_SESSION, text: oversized }))
  expect(message).toContain(`over the ${MAX_PAYLOAD_BYTES} byte bridge payload bound`)
  expect(h.published).toHaveLength(1)
})
