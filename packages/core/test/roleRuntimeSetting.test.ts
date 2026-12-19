import { expect, test } from "bun:test"
import {
  CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS_KEY,
  MAKINA_ROLE_RUNTIME_KEY,
} from "../src/externalKeys.ts"
import {
  MAX_CONCURRENT_ROLE_PROCESSES,
  ROLE_RUNTIME_PROCESS,
  roleCeiling,
  rolesRunAsProcesses,
  subagentCeiling,
} from "../src/roleRuntimeSetting.ts"

/** A host limit above the engine's cap on processes. */
const HOST_CEILING = 40

test("roles run as agents unless the setting names processes", () => {
  expect(rolesRunAsProcesses({})).toBe(false)
  expect(rolesRunAsProcesses({ [MAKINA_ROLE_RUNTIME_KEY]: "" })).toBe(false)
  expect(rolesRunAsProcesses({ [MAKINA_ROLE_RUNTIME_KEY]: ROLE_RUNTIME_PROCESS })).toBe(true)
})

test("a value the setting cannot mean refuses, naming the variable and the value", () => {
  expect(() => rolesRunAsProcesses({ [MAKINA_ROLE_RUNTIME_KEY]: "proces" })).toThrow(
    `refused: ${MAKINA_ROLE_RUNTIME_KEY} must be unset or process, not proces`,
  )
})

test("agents take the host's own ceiling and processes keep the engine's cap", () => {
  const ceiling = { [CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS_KEY]: String(HOST_CEILING) }
  expect(roleCeiling(ceiling)).toBe(HOST_CEILING)
  expect(roleCeiling({ ...ceiling, [MAKINA_ROLE_RUNTIME_KEY]: ROLE_RUNTIME_PROCESS })).toBe(
    MAX_CONCURRENT_ROLE_PROCESSES,
  )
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
