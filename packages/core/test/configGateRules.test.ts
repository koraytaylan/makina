import { expect, test } from "bun:test"
import { parseFactoryConfig } from "../src/config.ts"
import { parseGate } from "../src/configGates.ts"
import { GATE_TIMEOUT_RULE } from "../src/runShell.ts"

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
})

test("fails closed on invalid TOML", () => {
  expect(() => parseFactoryConfig("not [ valid toml")).toThrow(invalidTomlRefusal)
})

test("an invalid TOML refusal keeps the parser error as its cause without a name prefix", () => {
  let thrown: unknown
  try {
    parseFactoryConfig("not [ valid toml")
  } catch (error) {
    thrown = error
  }
  expect(thrown).toBeInstanceOf(Error)
  const { message, cause } = thrown as Error
  expect(cause).toBeInstanceOf(Error)
  expect(message).toBe(`factory.toml is not valid TOML: ${(cause as Error).message}`)
})

test("an array gate is refused as a non-table, not as a nameless gate", () => {
  expect(() => parseFactoryConfig('gates = [["a", "b"]]')).toThrow(gateTableRefusal)
  expect(() => parseGate(["a", "b"], 0)).toThrow(gateTableRefusal)
  expect(() => parseGate(null, 0)).toThrow(gateTableRefusal)
  expect(() => parseGate([], 0)).toThrow(gateTableRefusal)
})
