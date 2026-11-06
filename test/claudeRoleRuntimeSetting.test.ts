import { expect, test } from "bun:test"
import { MAX_CONCURRENT_ROLE_PROCESSES } from "../src/claude/roleProcessAdmission.ts"
import {
  ROLE_RUNTIME_PROCESS,
  roleCeiling,
  rolesRunAsProcesses,
} from "../src/claude/roleRuntimeSetting.ts"
import {
  CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS_KEY,
  MAKINA_ROLE_RUNTIME_KEY,
} from "../src/externalKeys.ts"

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
