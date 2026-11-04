import { parseFactoryConfig } from "../src/config.ts"
import { scratchDirectories } from "./execution.ts"

export const scratch = scratchDirectories("claude-settings-picker-")

/** The parsed factory config of a settings file's text, or undefined when no file was written. */
export function parsedConfigOf(
  text: string | undefined,
): ReturnType<typeof parseFactoryConfig> | undefined {
  if (text === undefined) {
    return undefined
  }
  return parseFactoryConfig(text)
}
