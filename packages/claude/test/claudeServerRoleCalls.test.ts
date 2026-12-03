import { expect, test } from "bun:test"
import { asRefusal } from "@makina/core/errorMessage.ts"
import { MAKINA_ROLE_CREDENTIAL_KEY } from "@makina/core/externalKeys.ts"
import type { MakinaTool } from "@makina/core/pluginContract.ts"
import { BRIDGE_ROLE_EVENT_CALL } from "../src/bridgeProtocol.ts"
import { createCallAdmission } from "../src/callAdmission.ts"
import { SESSION_ID_FIELD } from "../src/contract.ts"
import { createRoleCredentials } from "../src/roleRegistry.ts"
import type { RoleWireEvent } from "../src/roleWireEvents.ts"
import {
  type BridgeContext,
  bridgeCall,
  callCoreTool,
  UNKNOWN_ROLE_MESSAGE,
} from "../src/toolRouter.ts"
import { ENGINE_TEST_ENDPOINT } from "./claudeFakeEngine.ts"
import { fakeQueue } from "./claudeLifecycleFixtures.ts"
import { BRIDGE_TEST_TOKEN, signal } from "./claudeMcpHarness.ts"

const ROLE_ID = "6f1f4c4e-1f0c-4e5d-9a52-3f9c2b1d7a10"
const MAIN_SESSION = "session-main"

/** A core tool recording the session and arguments of each call. */
function recordingTool() {
  const calls: { readonly sessionId: unknown; readonly args: unknown }[] = []
  const tool = {
    name: "verify",
    description: "records",
    parameters: {},
    execute: (args: unknown, context: { readonly [SESSION_ID_FIELD]: string }) => {
      calls.push({ sessionId: context[SESSION_ID_FIELD], args })
      return Promise.resolve({ content: "ok" })
    },
  }
  return { calls, tools: () => [tool] as unknown as readonly MakinaTool[] }
}

test("a stamped call runs in its role's session, with the stamp taken off the tool's arguments", async () => {
  const { calls, tools } = recordingTool()
  const roles = createRoleCredentials()
  const credential = roles.add(ROLE_ID)
  const outcome = await callCoreTool(
    { tools, sessionId: MAIN_SESSION, signal: signal(), roles },
    "verify",
    { name: "tests", [MAKINA_ROLE_CREDENTIAL_KEY]: credential },
  )
  expect(outcome.isError).toBe(false)
  expect(calls).toEqual([{ sessionId: ROLE_ID, args: { name: "tests" } }])
})

test("a call with no stamp runs in the main session, as it always did", async () => {
  const { calls, tools } = recordingTool()
  const roles = createRoleCredentials()
  await callCoreTool({ tools, sessionId: MAIN_SESSION, signal: signal(), roles }, "verify", {
    name: "tests",
  })
  expect(calls).toEqual([{ sessionId: MAIN_SESSION, args: { name: "tests" } }])
})

test("a stamp that names no live role is refused and runs nothing", async () => {
  const { calls, tools } = recordingTool()
  const roles = createRoleCredentials()
  const removed = roles.add(ROLE_ID)
  roles.remove(ROLE_ID)
  const outcomes = await Promise.all(
    [removed, "forged", 1].map((credential) =>
      callCoreTool({ tools, sessionId: MAIN_SESSION, signal: signal(), roles }, "verify", {
        [MAKINA_ROLE_CREDENTIAL_KEY]: credential,
      }),
    ),
  )
  const texts = outcomes.map((outcome) => outcome.content[0].text)
  expect(new Set(texts)).toEqual(new Set([asRefusal(UNKNOWN_ROLE_MESSAGE)]))
  expect(outcomes.every((outcome) => outcome.isError)).toBe(true)
  const withoutStore = await callCoreTool(
    { tools, sessionId: MAIN_SESSION, signal: signal() },
    "verify",
    { [MAKINA_ROLE_CREDENTIAL_KEY]: "any" },
  )
  expect(withoutStore.isError).toBe(true)
  expect(calls).toEqual([])
})

/** A bridge context whose role events land in `events`. */
function roleEventBridge(events: RoleWireEvent[]): BridgeContext {
  return {
    endpoint: ENGINE_TEST_ENDPOINT,
    queue: fakeQueue().queue,
    commands: undefined as never,
    facts: undefined as never,
    command: { projectDir: "/unused-by-this-test" },
    roleEvent: (event) => {
      events.push(event)
      return { ok: true }
    },
  }
}

/** Makes one host_role_event call with `body`, as the engine server runs it for the mod. */
function postEvent(events: RoleWireEvent[], body: unknown) {
  return bridgeCall(
    { bridge: roleEventBridge(events), admission: createCallAdmission() },
    BRIDGE_ROLE_EVENT_CALL,
    body,
  )
}

const REPLY_PART: RoleWireEvent = {
  kind: "part",
  admissionId: "admission-1",
  index: 0,
  total: 1,
  text: "text",
}

test("host_role_event hands a well-formed event to the role channel", async () => {
  const events: RoleWireEvent[] = []
  const outcome = await postEvent(events, { event: REPLY_PART })
  expect(outcome).toEqual({ ok: true })
  expect(events).toEqual([REPLY_PART])
})

test("host_role_event refuses a malformed event and any extra field, a credential among them, and takes none of them", async () => {
  const events: RoleWireEvent[] = []
  const refused = await Promise.all(
    [
      { event: { kind: "part" } },
      { event: REPLY_PART, extra: 1 },
      { event: REPLY_PART, token: BRIDGE_TEST_TOKEN },
    ].map((body) => postEvent(events, body)),
  )
  const refusal = { ok: false, reason: "invalid-arguments" }
  expect(refused).toMatchObject([refusal, refusal, refusal])
  expect(events).toEqual([])
})
