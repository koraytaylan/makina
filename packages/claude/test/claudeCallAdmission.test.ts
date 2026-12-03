import { expect, test } from "bun:test"
import {
  CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS_KEY,
  MAKINA_ROLE_CREDENTIAL_KEY,
} from "@makina/core/externalKeys.ts"
import {
  BRIDGE_CALL_NAMES,
  BRIDGE_FACTS_CALL,
  BRIDGE_HELLO_TOOL,
  BRIDGE_REPLY_CALL,
} from "../src/bridgeProtocol.ts"
import {
  createCallAdmission,
  MAX_BRIDGE_CALLS_IN_FLIGHT,
  MAX_CORE_CALLS_IN_FLIGHT,
  subagentCeiling,
} from "../src/callAdmission.ts"
import { MAX_CONCURRENT_ROLE_PROCESSES } from "../src/roleProcessAdmission.ts"

const CORE_LIMIT = MAX_CORE_CALLS_IN_FLIGHT
const BRIDGE_LIMIT = MAX_BRIDGE_CALLS_IN_FLIGHT

test("a full core lane refuses the next core call, while bridge replies and facts posts still pass", () => {
  const admission = createCallAdmission()
  const releases = Array.from({ length: CORE_LIMIT }, () => admission.admit("makina_plan"))
  expect(releases.every((release) => release !== undefined)).toBe(true)
  expect(admission.admit("makina_implement")).toBeUndefined()
  expect(admission.admit(BRIDGE_REPLY_CALL)).toBeFunction()
  expect(admission.admit(BRIDGE_FACTS_CALL)).toBeFunction()
})

test("host_hello is admitted through the bridge lane with every bridge call, apart from the core lane", () => {
  const admission = createCallAdmission()
  const hellos = Array.from({ length: BRIDGE_LIMIT }, () => admission.admit(BRIDGE_HELLO_TOOL))
  expect(hellos.every((release) => release !== undefined)).toBe(true)
  expect(admission.admit(BRIDGE_HELLO_TOOL)).toBeUndefined()
  expect(BRIDGE_CALL_NAMES.map((name) => admission.admit(name))).toEqual(
    BRIDGE_CALL_NAMES.map(() => undefined),
  )
  expect(admission.admit("makina_plan")).toBeFunction()
})

test("a full bridge lane refuses the next bridge reply rather than queueing it", () => {
  const admission = createCallAdmission()
  const replies = Array.from({ length: BRIDGE_LIMIT }, () => admission.admit(BRIDGE_REPLY_CALL))
  expect(replies.every((release) => release !== undefined)).toBe(true)
  expect(admission.admit(BRIDGE_REPLY_CALL)).toBeUndefined()
  expect(admission.admit("verify", { [MAKINA_ROLE_CREDENTIAL_KEY]: "credential" })).toBeFunction()
})

test("releasing a call frees its slot once, and a repeated release frees nothing more", () => {
  const admission = createCallAdmission()
  const first = admission.admit("makina_plan")
  for (let index = 1; index < CORE_LIMIT; index += 1) {
    admission.admit("makina_plan")
  }
  expect(admission.admit("makina_plan")).toBeUndefined()
  first?.()
  first?.()
  expect(admission.admit("makina_plan")).toBeFunction()
  expect(admission.admit("makina_plan")).toBeUndefined()
})

test("a call the role hook stamped runs in the role lane, sized to the host's subagents, apart from the core lane", () => {
  const roleCalls = 2
  const stamped = { [MAKINA_ROLE_CREDENTIAL_KEY]: "credential" }
  const admission = createCallAdmission(roleCalls)
  const held = Array.from({ length: roleCalls }, () => admission.admit("verify", stamped))
  expect(held.every((release) => release !== undefined)).toBe(true)
  expect(admission.admit("verify", stamped)).toBeUndefined()
  expect(admission.admit("verify", {})).toBeFunction()
  held[0]?.()
  expect(admission.admit("verify", stamped)).toBeFunction()
})

test("the subagent ceiling follows the host's variable both ways, and nonsense counts as unset", () => {
  const ceiling = (value: string | undefined) =>
    subagentCeiling({ [CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS_KEY]: value })
  const lower = 2
  const higher = 40
  expect(ceiling(String(lower))).toBe(lower)
  expect(ceiling(String(higher))).toBe(higher)
  for (const value of [undefined, "", "0", "-1", "many"]) {
    expect(ceiling(value)).toBe(MAX_CONCURRENT_ROLE_PROCESSES)
  }
})
