/**
 * Holds the commands the core registers on the Claude Code engine until Phase 4
 * consumes them. A batch is validated whole before it is stored, a duplicate
 * name is refused rather than overwritten, and host_status sees only the
 * name and description of each entry.
 */

import type { MakinaCommand } from "../plugin.ts"
import type { CommandRegistry } from "./contract.ts"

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
      const batch = new Set<string>()
      for (const command of commands) {
        if (!isCommandName(command.name)) {
          throw new Error(
            `command name is not kebab-case or exceeds ${MAX_COMMAND_NAME_LENGTH} characters`,
          )
        }
        if (typeof command.description !== "string") {
          throw new Error(`command ${command.name} has no description`)
        }
        if (stored.has(command.name) || batch.has(command.name)) {
          throw new Error(`command ${command.name} is already registered`)
        }
        batch.add(command.name)
      }
      for (const command of commands) {
        stored.set(command.name, command)
      }
    },
    list: () => [...stored.values()].map(({ name, description }) => ({ name, description })),
  }
}

export { createCommandRegistry, MAX_COMMAND_NAME_LENGTH }
