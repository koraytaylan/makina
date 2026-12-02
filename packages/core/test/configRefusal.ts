import { parseFactoryConfig } from "../src/config.ts"
import { errorMessage } from "../src/errorMessage.ts"
import type { FactoryConfig } from "../src/types.ts"

/** Parse the lines of a factory.toml. */
export function parsedLines(...lines: string[]): FactoryConfig {
  return parseFactoryConfig(lines.join("\n"))
}

/** The message the lines of a factory.toml are refused with, or an empty text when they are accepted. */
export function refusal(...lines: string[]): string {
  try {
    parsedLines(...lines)
  } catch (error) {
    return errorMessage(error)
  }
  return ""
}
