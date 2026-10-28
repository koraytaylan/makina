import { expect, test } from "bun:test"
import { createCommandRegistry, MAX_COMMAND_NAME_LENGTH } from "../src/claude/commandRegistry.ts"
import type { MakinaCommand } from "../src/plugin.ts"

function command(name: string, description = `${name} description`): MakinaCommand {
  return { name, description, execute: () => Promise.resolve() }
}

test("the command registry stores each batch whole, refuses duplicates, and lists name and description only", () => {
  const registry = createCommandRegistry()
  registry.register([command("makina-plan", "plan it"), command("makina-stop-plan", "stop it")])
  expect(registry.list()).toEqual([
    { name: "makina-plan", description: "plan it" },
    { name: "makina-stop-plan", description: "stop it" },
  ])

  expect(() => registry.register([command("makina-init"), command("makina-init")])).toThrow(
    "command makina-init is already registered",
  )
  expect(() => registry.register([command("makina-init"), command("makina-plan")])).toThrow(
    "command makina-plan is already registered",
  )
  expect(registry.list().map((entry) => entry.name)).toEqual(["makina-plan", "makina-stop-plan"])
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
    expect(() => registry.register([command("makina-init"), command(invalid)])).toThrow(
      `command name is not kebab-case or exceeds ${MAX_COMMAND_NAME_LENGTH} characters`,
    )
  }
  expect(() =>
    registry.register([{ name: "makina-ok", execute: () => Promise.resolve() } as never]),
  ).toThrow("command makina-ok has no description")
  expect(registry.list()).toEqual([])
})
