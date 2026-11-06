import { expect, test } from "bun:test"
import { BRIDGE_ROLE_EVENT_TOOL } from "../src/claude/bridgeProtocol.ts"
import { SESSION_ID_FIELD } from "../src/claude/contract.ts"
import { createRoleCredentials } from "../src/claude/roleRegistry.ts"
import type { RoleWireEvent } from "../src/claude/roleWireEvents.ts"
import {
  type BridgeContext,
  callCoreTool,
  routeCall,
  UNKNOWN_ROLE_MESSAGE,
} from "../src/claude/toolRouter.ts"
import { asRefusal } from "../src/errorMessage.ts"
import { MAKINA_ROLE_CREDENTIAL_KEY } from "../src/externalKeys.ts"
import type { MakinaTool } from "../src/pluginContract.ts"
import { fakeQueue, textOf } from "./claudeLifecycleFixtures.ts"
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
    token: BRIDGE_TEST_TOKEN,
    instance: "",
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

/** Calls host_role_event through the router. */
function postEvent(events: RoleWireEvent[], args: unknown) {
  return routeCall(
    roleEventBridge(events),
    { tools: () => [], sessionId: undefined, signal: signal() },
    { name: BRIDGE_ROLE_EVENT_TOOL, args, cancel: signal() },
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
  const outcome = await postEvent(events, { event: REPLY_PART, token: BRIDGE_TEST_TOKEN })
  expect(textOf(outcome)).toEqual({ ok: true })
  expect(events).toEqual([REPLY_PART])
})

test("host_role_event refuses a wrong credential, a malformed event and an extra field, and takes none of them", async () => {
  const events: RoleWireEvent[] = []
  const refused = await Promise.all(
    [
      { event: REPLY_PART, token: "wrong" },
      { event: { kind: "part" }, token: BRIDGE_TEST_TOKEN },
      { event: REPLY_PART, extra: 1, token: BRIDGE_TEST_TOKEN },
    ].map((args) => postEvent(events, args)),
  )
  expect(refused.map((outcome) => outcome.isError)).toEqual([true, true, true])
  expect(events).toEqual([])
})
