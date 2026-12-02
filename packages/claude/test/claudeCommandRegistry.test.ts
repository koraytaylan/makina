import { expect, test } from "bun:test"
import {
  INIT_COMMAND_TEXT,
  PLAN_COMMAND_NAME,
  STOP_PLAN_COMMAND_TEXT,
} from "@makina/core/commandText.ts"
import { createCommandRegistry, MAX_COMMAND_NAME_LENGTH } from "../src/commandRegistry.ts"
import { command } from "./claudeLifecycleFixtures.ts"

test("the command registry stores each batch whole, refuses duplicates, and lists name and description only", () => {
  const registry = createCommandRegistry()
  registry.register([
    command(PLAN_COMMAND_NAME, "plan it"),
    command(STOP_PLAN_COMMAND_TEXT.name, "stop it"),
  ])
  expect(registry.list()).toEqual([
    { name: PLAN_COMMAND_NAME, description: "plan it" },
    { name: STOP_PLAN_COMMAND_TEXT.name, description: "stop it" },
  ])

  expect(() =>
    registry.register([command(INIT_COMMAND_TEXT.name), command(INIT_COMMAND_TEXT.name)]),
  ).toThrow(`command ${INIT_COMMAND_TEXT.name} is already registered`)
  expect(() =>
    registry.register([command(INIT_COMMAND_TEXT.name), command(PLAN_COMMAND_NAME)]),
  ).toThrow(`command ${PLAN_COMMAND_NAME} is already registered`)
  expect(registry.list().map((entry) => entry.name)).toEqual([
    PLAN_COMMAND_NAME,
    STOP_PLAN_COMMAND_TEXT.name,
  ])
})

test("the command registry refuses invalid names and descriptions without storing any command of the batch", () => {
  const registry = createCommandRegistry()
  const invalidNames = [
    "",
    "Makina",
    "makina plan",
    "1plan",
    "x".repeat(MAX_COMMAND_NAME_LENGTH + 1),
  ]
  for (const invalid of invalidNames) {
    expect(() => registry.register([command(INIT_COMMAND_TEXT.name), command(invalid)])).toThrow(
      `command name is not kebab-case or exceeds ${MAX_COMMAND_NAME_LENGTH} characters`,
    )
  }
  expect(() =>
    registry.register([{ name: "makina-ok", execute: () => Promise.resolve() } as never]),
  ).toThrow("command makina-ok has no description")
  expect(registry.list()).toEqual([])
})
