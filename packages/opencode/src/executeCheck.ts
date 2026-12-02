/**
 * The Code Mode check on a role's `execute` result. Code Mode runs the code as a script, so a tool the
 * code calls only inside a function nothing calls (an `async function main() {...}` never invoked)
 * runs no tool and yields `null`. A model that reads that `null` as a pending effect repeats the call
 * and polls files for it, so the host names the cause in the result the role reads.
 */

import { isPlainRecord } from "@makina/core/record.ts"
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"
import type { Result } from "@opencode/plugin/promise/tool"
import type { EnvironmentRegistry } from "./pluginSessionRegistry.ts"

/** The Code Mode tool that runs a model's code. */
const EXECUTE_TOOL = "execute"

/** A reference to the Code Mode `tools` object, which every catalog call path starts with. */
const TOOL_REFERENCE = /\btools\s*[.[]/u

/** Result texts of code that produced no value. */
const NO_VALUE_TEXTS = new Set(["", "null", "undefined"])

/** The note the host appends to a result whose code named a tool but ran none. */
const UNCALLED_TOOL_NOTE =
  "makina: this code named a tool but ran none, so nothing happened and the null result is not a tool's answer. Code Mode runs the code as a script: a tool called only inside a function that nothing calls (such as an async function main() never invoked) never runs. Call the tool at the top level with an explicit return await, and do not repeat this code unchanged or poll files for its effect."

/** The content parts of `result`, whose content the host may give as one text, a list or nothing. */
function contentParts(result: Result): Exclude<Result["content"], string | undefined> {
  const { content } = result
  if (content === undefined) {
    return []
  }
  if (typeof content === "string") {
    return [{ type: "text", text: content }]
  }
  return content
}

/**
 * Whether a completed `execute` result came from code that names a tool yet ran none and returned no
 * value: the host recorded an empty `toolCalls` list and only empty or null texts.
 */
function ranNoNamedTool(input: unknown, result: Result): boolean {
  const calls = result.metadata?.toolCalls
  if (!(Array.isArray(calls) && calls.length === 0)) {
    return false
  }
  if (
    !(isPlainRecord(input) && typeof input.code === "string" && TOOL_REFERENCE.test(input.code))
  ) {
    return false
  }
  return contentParts(result).every(
    (part) => part.type === "text" && NO_VALUE_TEXTS.has(part.text.trim()),
  )
}

/** `result` with the uncalled-tool note appended, when its code named a tool but ran none. */
function checkedExecuteResult(input: unknown, result: Result): Result {
  if (!ranNoNamedTool(input, result)) {
    return result
  }
  return {
    ...result,
    content: [...contentParts(result), { type: "text", text: UNCALLED_TOOL_NOTE }],
  }
}

/** Append the uncalled-tool note to every role session's `execute` result that ran no named tool. */
function registerExecuteCheck(context: PluginContext, registry: EnvironmentRegistry) {
  return context.tool.hook("execute.after", (event) => {
    if (
      event.tool !== EXECUTE_TOOL ||
      event.status !== "completed" ||
      !registry.sessions.has(event.sessionID)
    ) {
      return
    }
    event.result = checkedExecuteResult(event.input, event.result)
  })
}

export { checkedExecuteResult, registerExecuteCheck, UNCALLED_TOOL_NOTE }
