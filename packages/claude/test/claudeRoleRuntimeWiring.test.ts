import { expect, test } from "bun:test"
import { join } from "node:path"
import type { SessionApi } from "@makina/core/sessions.ts"
import { withStateHome } from "@makina/core/test/env.ts"
import { initTestRepository, scratchDirectories } from "@makina/core/test/execution.ts"
import { within } from "@makina/core/test/timing.ts"
import { BRIDGE_FACTS_CALL } from "../src/bridgeProtocol.ts"
import { createBridgeQueue } from "../src/bridgeQueue.ts"
import { createCallAdmission } from "../src/callAdmission.ts"
import { createCommandRegistry } from "../src/commandRegistry.ts"
import type { ClaudeHostParts } from "../src/contract.ts"
import { SESSION_ID_FIELD } from "../src/contract.ts"
import { createClaudeHost } from "../src/host.ts"
import { startClaudeServer } from "../src/lifecycle.ts"
import { createMainSessionFacts, FACTS_INVALID_MESSAGE } from "../src/roleRegistry.ts"
import { type BridgeContext, bridgeCall } from "../src/toolRouter.ts"
import { ENGINE_TEST_ENDPOINT } from "./claudeFakeEngine.ts"
import {
  engineConfig,
  projectDirectory,
  serveUntilAborted,
  WAIT_LABEL,
} from "./claudeLifecycleFixtures.ts"
import { BRIDGE_TEST_TOKEN } from "./claudeMcpHarness.ts"
import {
  eventQueue,
  failureOf,
  fakeBridge,
  fakeRoles,
  supervisorOver,
} from "./claudeRoleLifecycleFixtures.ts"

/** The suffix of the state home an engine start derives under its isolated XDG_STATE_HOME. */
const STATE_HOME_SUFFIX = /\/makina$/u
const scratch = scratchDirectories("claude-role-wiring-")

type EngineLifecycle = Awaited<ReturnType<typeof startClaudeServer>>

test("the lifecycle binds the role runtime until unload, so a role prompt reaches its process", async () => {
  const root = await scratch()
  await initTestRepository(root)
  const events: string[] = []
  const roles = fakeRoles(() => ({}), events)
  const supervisor = supervisorOver(roles.create)
  const { api, lifecycle } = await startWiredEngine({
    root,
    events,
    queue: eventQueue(events),
    roles: supervisor,
  })
  const created = await createPromptableRole(api, root)
  // The fake process accepts its start; its send is the one unfinished fixture call, so the prompt
  // reaches the process and fails there, which proves the runtime is bound.
  const reached = await failureOf(
    api.prompt({ [SESSION_ID_FIELD]: created.id, text: "task", id: "msg_1" }),
  )
  expect(reached.message).toBe("role turns are not used here")
  expect(supervisor.process(created.id)).toBeDefined()

  await within(lifecycle.unload(), WAIT_LABEL)

  const after = await createPromptableRole(api, root)
  const unbound = await failureOf(api.prompt({ [SESSION_ID_FIELD]: after.id, text: "task" }))
  expect(unbound.message).toContain("the Claude Code role runtime is not running")
})

test("a role's mask covers the whole role state root and the engine server's directory, not only its own directory", async () => {
  const root = await scratch()
  await initTestRepository(root)
  const events: string[] = []
  const roles = fakeRoles(() => ({}), events)
  const { api, lifecycle } = await startWiredEngine({
    root,
    events,
    queue: eventQueue(events),
    roles: supervisorOver(roles.create),
    endpointDirectory: join(root, "engine"),
  })
  const created = await createPromptableRole(api, root)
  await failureOf(api.prompt({ [SESSION_ID_FIELD]: created.id, text: "task", id: "msg_1" }))
  // The state home is isolated per engine start and removed after it, so only its shape is checked here.
  expect(roles.made[0]?.specs()[0]?.maskPaths).toEqual([
    join(root, "roles"),
    expect.stringMatching(STATE_HOME_SUFFIX),
    join(root, "engine"),
  ])
  await within(lifecycle.unload(), WAIT_LABEL)
})

test("a notice the bridge queue refuses reaches the core as that refusal, not as a silent drop", async () => {
  const root = await scratch()
  await initTestRepository(root)
  const events: string[] = []
  const queue = eventQueue(events)
  const refusing = {
    ...queue,
    enqueue: () => ({
      ok: false as const,
      reason: "closed" as const,
      message: "bridge queue is closed",
    }),
  }
  const sessionId = "session-notice-refusal"
  const { api, lifecycle } = await startWiredEngine({
    root,
    events,
    queue: refusing,
    roles: supervisorOver(fakeRoles().create),
    sessionId,
  })
  const refused = await failureOf(
    api.synthetic?.({ [SESSION_ID_FIELD]: sessionId, text: "milestone" }) ?? Promise.resolve(),
  )
  expect(refused.message).toContain("bridge queue is closed")
  await within(lifecycle.unload(), WAIT_LABEL)
})

test("host_facts stores the main session's model and effort, and refuses a body with any other field", async () => {
  const facts = createMainSessionFacts()
  const bridge: BridgeContext = {
    endpoint: ENGINE_TEST_ENDPOINT,
    queue: createBridgeQueue(),
    commands: createCommandRegistry(),
    facts,
    command: { projectDir: "/unused-by-this-test" },
    roleEvent: () => ({ ok: true }),
  }
  const context = { bridge, admission: createCallAdmission() }
  const recorded = await bridgeCall(context, BRIDGE_FACTS_CALL, { model: "sonnet", effort: "high" })
  expect(recorded).toEqual({ ok: true, changed: true })
  expect(facts.current()).toEqual({ model: "sonnet", effort: "high" })

  const refused = await bridgeCall(context, BRIDGE_FACTS_CALL, {
    model: "opus",
    effort: "low",
    token: BRIDGE_TEST_TOKEN,
  })
  expect(refused).toEqual({
    ok: false,
    reason: "invalid-arguments",
    message: FACTS_INVALID_MESSAGE,
  })
  expect(facts.current()).toEqual({ model: "sonnet", effort: "high" })
})

/**
 * Starts the engine over `queue` with `roles` supervising, and returns the session API its host
 * exposed, so a test drives prompts through the wiring the load path builds.
 */
async function startWiredEngine(wiring: {
  readonly root: string
  readonly events: string[]
  readonly queue: ReturnType<typeof eventQueue>
  readonly roles: ReturnType<typeof supervisorOver>
  readonly sessionId?: string
  readonly endpointDirectory?: string
}): Promise<{ readonly api: SessionApi; readonly lifecycle: EngineLifecycle }> {
  const { root, events, queue, roles, sessionId, endpointDirectory } = wiring
  let parts: ClaudeHostParts | undefined
  const lifecycle = await within(
    withStateHome("claude-role-wiring-", () =>
      startClaudeServer(engineConfig(projectDirectory(), sessionId), queue, {
        createHost: (config) => {
          parts = createClaudeHost(config)
          return parts
        },
        serve: serveUntilAborted(),
        createRoleBridge: () => fakeBridge(events),
        roles,
        roleStateRoot: join(root, "roles"),
        endpointDirectory,
      }),
    ),
    WAIT_LABEL,
  )
  const api = parts?.host.sessions.api
  if (api === undefined) {
    throw new Error("the engine host exposed no session API")
  }
  return { api, lifecycle }
}

/** A role created in `root` with its environment set, so a prompt reaches the runtime. */
async function createPromptableRole(api: SessionApi, root: string): Promise<{ id: string }> {
  const created = await api.create({
    title: "developer",
    parentId: undefined,
    directory: root,
    model: "sonnet#low",
    rules: [],
  })
  await api.environment?.({ [SESSION_ID_FIELD]: created.id, variables: {}, checkout: root })
  return created
}
