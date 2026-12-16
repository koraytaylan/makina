import { expect, test } from "bun:test"
import { parseFactoryConfig } from "../src/config.ts"
import { editedConfig } from "../src/configEdit.ts"
import { parseGate } from "../src/configGates.ts"
import { editedInitSettings } from "../src/configInitEdit.ts"
import { editedAllRoleModels, editedRoleModel } from "../src/configModelEdit.ts"
import { editedSource } from "../src/configSourceEdit.ts"
import { declarationLength, splitTomlLines } from "../src/configTomlLines.ts"
import { currentAnswers } from "../src/initCurrent.ts"
import { GATE_TIMEOUT_RULE } from "../src/runShell.ts"
import { refusal } from "./configRefusal.ts"

const emptyGatesRefusal = /\[\[gates\]\] must be a non-empty array/u
const gateCommandRefusal = /needs a non-empty command/u
const gateNameRefusal = /needs a non-empty name/u
const gateTableRefusal = /^factory\.toml: gates\[0\] must be a table$/u
const gateNulRefusal = /gates\[0\] \(proof\) command must not contain a NUL byte/u
const invalidTomlRefusal = /is not valid TOML/u

const EXPECTED_GATE_TIMEOUT_MS = 3_600_000

test("fails closed on bad gates", () => {
  expect(() => parseFactoryConfig("gates = []")).toThrow(emptyGatesRefusal)
  expect(() => parseFactoryConfig("[[gates]]")).toThrow(gateNameRefusal)
  expect(() => parseFactoryConfig('[[gates]]\nname = "a"')).toThrow(gateCommandRefusal)
  expect(() => parseFactoryConfig('[[gates]]\nname = ""\ncommand = "true"')).toThrow(
    gateNameRefusal,
  )
})

test("refuses a gate command carrying a NUL byte at load time, naming the gate", () => {
  expect(() =>
    parseFactoryConfig('[[gates]]\nname = "proof"\ncommand = "bun test\\u0000--bail"'),
  ).toThrow(gateNulRefusal)
  expect(() => parseGate({ name: "proof", command: "true\0" }, 0)).toThrow(gateNulRefusal)
})

test("gate deadlines use explicit positive millisecond values", () => {
  const configured = '[[gates]]\nname = "proof"\ncommand = "true"\ntimeout_ms = '
  expect(parseFactoryConfig(`${configured}3600000`).gates[0]?.timeoutMs).toBe(
    EXPECTED_GATE_TIMEOUT_MS,
  )
  for (const invalid of ["0", "-1", "1.5", '"100"', "2147483648"]) {
    expect(() => parseFactoryConfig(`${configured}${invalid}`)).toThrow(
      `gates[0].timeout_ms ${GATE_TIMEOUT_RULE}`,
    )
  }
})

test.each([
  ['scop = "task"', "scop", "scope"],
  ["timeout = 60000", "timeout", "timeout_ms"],
])("refuses an unknown key in an indexed gate: %s", (setting, key, suggestion) => {
  const message = refusal(
    "[[gates]]",
    'name = "unit"',
    'command = "true"',
    "[[gates]]",
    'name = "lint"',
    'command = "true"',
    setting,
  )
  expect(message).toStartWith(`factory.toml: gates[1].${key} is not a setting`)
  expect(message).toContain(`Did you mean '${suggestion}'?`)
})

test("gate scopes and complete input closures are validated without guessing heavyweight commands", () => {
  const gate = '[[gates]]\nname = "focused"\ncommand = "true"\n'
  expect(
    parseFactoryConfig(`${gate}scope = "task"\ninputs = ["src/**", "package.json"]`).gates[0],
  ).toEqual({
    name: "focused",
    command: "true",
    scope: "task",
    inputs: ["src/**", "package.json"],
  })
  expect(parseFactoryConfig(`${gate}scope = "integration"`).gates[0]?.scope).toBe("integration")
  for (const invalid of ['"all"', "false", "1"]) {
    expect(() => parseFactoryConfig(`${gate}scope = ${invalid}`)).toThrow("scope")
  }
  for (const invalid of [
    "[]",
    '[""]',
    '["../escape"]',
    '["{src/**,../escape}"]',
    '["/absolute"]',
    '["!src/**"]',
    "[1]",
    '"src/**"',
  ]) {
    expect(() => parseFactoryConfig(`${gate}inputs = ${invalid}`)).toThrow("inputs")
  }
  expect(() => parseFactoryConfig(`${gate}\n${gate}`)).toThrow("unique names")
  for (const root of [".", "./", "././"]) {
    expect(() => parseFactoryConfig(`${gate}inputs = ["src/**", "${root}"]`)).toThrow(
      "omit inputs to check the whole checkout",
    )
  }
})

test("only configured integration gates can opt into intermediate landings", () => {
  const gate = '[[gates]]\nname = "lint"\ncommand = "bun lint"\n'
  expect(parseFactoryConfig(gate).gates[0]?.afterLanding).toBeUndefined()
  expect(parseFactoryConfig(`${gate}after_landing = true`).gates[0]?.afterLanding).toBe(true)
  expect(parseFactoryConfig(`${gate}after_landing = false`).gates).toEqual(
    parseFactoryConfig(gate).gates,
  )
  for (const setting of ['after_landing = "true"', 'scope = "task"\nafter_landing = true']) {
    expect(() => parseFactoryConfig(gate + setting)).toThrow(
      "gates[0].after_landing must be a boolean on a plan gate",
    )
  }
})

test("fails closed on invalid TOML", () => {
  expect(() => parseFactoryConfig("not [ valid toml")).toThrow(invalidTomlRefusal)
})

/** How often the made-up token repeats its letters: the length of a real token's shape. */
const TOKEN_REPEATS = 13

/** A made-up token shape, written where a variable's name belongs. */
const MADE_UP_TOKEN = "abcd".repeat(TOKEN_REPEATS)

/** Where the parser finds the fault: the token's line, and the column of the token or of the line's end. */
const FAULT_LINE = 2
const TOKEN_KEY = "token_env = "
const UNQUOTED_COLUMN = TOKEN_KEY.length + 1
const OPEN_QUOTE_COLUMN = `${TOKEN_KEY}"${MADE_UP_TOKEN}`.length + 1

/** What `read` threw for `text`. */
function thrownBy(read: (text: string) => unknown, text: string): Error {
  try {
    read(text)
  } catch (error) {
    return error as Error
  }
  throw new Error("nothing was thrown")
}

test.each([
  [
    "a value without quotes",
    `[azure]\n${TOKEN_KEY}${MADE_UP_TOKEN}\n`,
    FAULT_LINE,
    UNQUOTED_COLUMN,
  ],
  ["a quote left open", `[azure]\n${TOKEN_KEY}"${MADE_UP_TOKEN}\n`, FAULT_LINE, OPEN_QUOTE_COLUMN],
])(
  "an invalid TOML refusal names the line and column of the fault and quotes nothing of the file: %s",
  (_name, text, line, column) => {
    const readers: ((text: string) => unknown)[] = [
      parseFactoryConfig,
      currentAnswers,
      (settings) => editedInitSettings(settings, { concurrency: "2" }),
      (settings) => editedSource(settings, { kind: "plans" }),
      (settings) => editedConfig(settings, { concurrency: 2 }),
      (settings) => editedRoleModel(settings, "architect", "provider/model"),
      (settings) => editedRoleModel(settings, "architect", null),
      editedAllRoleModels,
    ]
    for (const read of readers) {
      const { message, cause } = thrownBy(read, text)
      expect(message).toStartWith(
        `factory.toml is not valid TOML: line ${line}, column ${column}: `,
      )
      expect(message).not.toContain(MADE_UP_TOKEN)
      expect(message).not.toContain("\n")
      expect(cause).toBeUndefined()
    }
  },
)

test.each([
  ["a value without quotes", `${TOKEN_KEY}${MADE_UP_TOKEN}`],
  ["a quote left open", `${TOKEN_KEY}"${MADE_UP_TOKEN}`],
])(
  "the line editor's refusal of a declaration it cannot read names the declaration and quotes nothing of it: %s",
  (_name, declaration) => {
    const { lines } = splitTomlLines(`[azure]\n${declaration}\n`)
    const { message } = thrownBy(
      () => declarationLength(lines, FAULT_LINE - 1, lines.length, "token_env"),
      "",
    )
    expect(message).toBe("Cannot safely edit this token_env declaration.")
  },
)

test("an array gate is refused as a non-table, not as a nameless gate", () => {
  expect(() => parseFactoryConfig('gates = [["a", "b"]]')).toThrow(gateTableRefusal)
  expect(() => parseGate(["a", "b"], 0)).toThrow(gateTableRefusal)
  expect(() => parseGate(null, 0)).toThrow(gateTableRefusal)
  expect(() => parseGate([], 0)).toThrow(gateTableRefusal)
})
