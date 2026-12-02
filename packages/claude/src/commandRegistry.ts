/**
 * Holds the commands the core registers on the Claude Code engine. A batch is
 * validated whole before it is stored, a duplicate name is refused rather than
 * overwritten, and the listing gives only the name and description of each
 * entry. The mod registers its own catalog (commandCatalog.ts) with Claude Code,
 * not these entries.
 */

import type { MakinaCommand } from "@makina/core/pluginContract.ts"
import { assertUniqueNames, type CommandRegistry } from "./contract.ts"

/** Longest command name the registry accepts. */
const MAX_COMMAND_NAME_LENGTH = 64

const COMMAND_NAME_PATTERN = /^[a-z][a-z0-9-]*$/u

/** A command name the registry can store: kebab-case, bounded, and a string. */
function isCommandName(name: unknown): name is string {
  return (
    typeof name === "string" &&
    name.length <= MAX_COMMAND_NAME_LENGTH &&
    COMMAND_NAME_PATTERN.test(name)
  )
}

/** A fresh, empty registry; every host instance owns its own. */
function createCommandRegistry(): CommandRegistry {
  const stored = new Map<string, MakinaCommand>()
  return {
    register: (commands) => {
      for (const command of commands) {
        if (!isCommandName(command.name)) {
          throw new Error(
            `command name is not kebab-case or exceeds ${MAX_COMMAND_NAME_LENGTH} characters`,
          )
        }
        if (typeof command.description !== "string") {
          throw new Error(`command ${command.name} has no description`)
        }
      }
      assertUniqueNames(
        "command",
        new Set(stored.keys()),
        commands.map((command) => command.name),
      )
      for (const command of commands) {
        stored.set(command.name, command)
      }
    },
    list: () => [...stored.values()].map(({ name, description }) => ({ name, description })),
    find: (name) => stored.get(name),
  }
}

export { createCommandRegistry, isCommandName, MAX_COMMAND_NAME_LENGTH }
