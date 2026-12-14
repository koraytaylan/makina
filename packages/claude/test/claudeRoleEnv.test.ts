import { expect, test } from "bun:test"
import { applyFactoryConfig, parseFactoryConfig } from "@makina/core/config.ts"
import { TMP_VARIABLE } from "@makina/core/test/env.ts"
import {
  isScrubbedName,
  ROLE_RULES_VARIABLE,
  roleEnvironment,
  SCRUBBED_NAMES,
  SCRUBBED_PREFIX,
  scrubbedEnvironment,
} from "../src/roleEnv.ts"

/** An environment record from name and value pairs; a name is a string, never a property key. */
function envOf(entries: readonly (readonly [string, string])[]): Record<string, string> {
  return Object.fromEntries(entries)
}

const HOST: NodeJS.ProcessEnv = Object.fromEntries([
  ["PATH", "/usr/bin"],
  ["HOME", "/home/someone"],
  ["CLAUDECODE", "1"],
  ["CLAUDE_PID", "99"],
  ["CLAUDE_EFFORT", "high"],
  ["CLAUDE_CODE_SESSION_ID", "session"],
  ["CLAUDE_CONFIG_DIR", "/config"],
  ["ANTHROPIC_API_KEY", "sk-secret"],
  ["UNSET", undefined],
])

test("the scrubbed environment keeps the host's own variables and drops every Claude Code and API key name", () => {
  expect(scrubbedEnvironment(HOST)).toEqual(
    envOf([
      ["PATH", "/usr/bin"],
      ["HOME", "/home/someone"],
    ]),
  )
})

test("a name is scrubbed when it is CLAUDECODE, ANTHROPIC_API_KEY or starts with CLAUDE_", () => {
  expect(
    [...SCRUBBED_NAMES, `${SCRUBBED_PREFIX}PID`, `${SCRUBBED_PREFIX}CODE_ENTRYPOINT`].every(
      isScrubbedName,
    ),
  ).toBe(true)
  expect(["PATH", "CLAUDE", "MY_CLAUDE_VALUE", "claudecode"].some(isScrubbedName)).toBe(false)
})

test("the role environment overlays the role's variables and then the spawner's variables", () => {
  const environment = roleEnvironment(
    HOST,
    envOf([
      [TMP_VARIABLE, "/work/tmp"],
      ["PATH", "/role/bin"],
    ]),
    { [ROLE_RULES_VARIABLE]: "/state/rules.json" },
  )
  expect(environment).toEqual(
    envOf([
      ["PATH", "/role/bin"],
      ["HOME", "/home/someone"],
      [TMP_VARIABLE, "/work/tmp"],
      [ROLE_RULES_VARIABLE, "/state/rules.json"],
    ]),
  )
})

test("a role variable naming a scrubbed name is refused and the host environment is unchanged", () => {
  const before = { ...HOST }
  expect(() => roleEnvironment(HOST, envOf([["CLAUDE_CODE_SESSION_ID", "forged"]]), {})).toThrow(
    "refused: role variable CLAUDE_CODE_SESSION_ID is a Claude Code variable the role environment scrubs",
  )
  expect(() => roleEnvironment(HOST, envOf([["ANTHROPIC_API_KEY", "sk-forged"]]), {})).toThrow(
    "refused: role variable ANTHROPIC_API_KEY is a Claude Code variable the role environment scrubs",
  )
  expect(HOST).toEqual(before)
})

test("a role variable the spawner also sets is refused rather than overridden", () => {
  expect(() =>
    roleEnvironment(
      HOST,
      envOf([[ROLE_RULES_VARIABLE, "/elsewhere/rules.json"]]),
      envOf([[ROLE_RULES_VARIABLE, "/state/rules.json"]]),
    ),
  ).toThrow(
    `refused: role variable ${ROLE_RULES_VARIABLE} is set by the role spawner and may not be overridden`,
  )
})

test("a role variable named like an inherited Object property is not mistaken for a spawner variable", () => {
  const environment = roleEnvironment(HOST, envOf([["toString", "role"]]), {})
  expect(environment).toMatchObject({ toString: "role" })
  expect(
    roleEnvironment(HOST, envOf([["constructor", "role"]]), { [ROLE_RULES_VARIABLE]: "/rules" }),
  ).toMatchObject({ constructor: "role", [ROLE_RULES_VARIABLE]: "/rules" })
})

test("a role process and its sealed shell environment never hold a variable the settings name for a service", () => {
  const secret = "MAKINA_ROLE_ENV_TEST_GITHUB_TOKEN"
  applyFactoryConfig(parseFactoryConfig(`[github]\ntoken_env = "${secret}"\n`))
  const host = { ...HOST, ...envOf([[secret, "test-token"]]) }
  const expected = envOf([
    ["PATH", "/usr/bin"],
    ["HOME", "/home/someone"],
  ])
  expect(scrubbedEnvironment(host)).toEqual(expected)
  expect(roleEnvironment(host, {}, { [ROLE_RULES_VARIABLE]: "/rules" })).toEqual({
    ...expected,
    [ROLE_RULES_VARIABLE]: "/rules",
  })
  expect(host[secret]).toBe("test-token")
})
