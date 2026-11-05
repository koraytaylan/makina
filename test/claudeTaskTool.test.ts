import { expect, test } from "bun:test"
import { SESSION_ID_FIELD } from "../src/claude/contract.ts"
import { createClaudeHost } from "../src/claude/host.ts"
import { startMakina } from "../src/plugin.ts"
import { TASK_INSTRUCTIONS_LIMIT } from "../src/taskOrchestratorTypes.ts"
import { engineConfig } from "./claudeLifecycleFixtures.ts"
import { SESSION_ID } from "./claudeMcpHarness.ts"
import { withStateHome } from "./env.ts"
import { scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("claude-task-tool-")

/** Invalid task arguments, each of which the tool must refuse with ok:false rather than throw. */
const INVALID_ARGUMENTS: readonly [string, unknown][] = [
  ["unknown keys", { action: "advance", extra: true }],
  ["a bad action", { action: "finish" }],
  ["non-string instructions", { action: "advance", instructions: 7 }],
  [
    "oversize instructions",
    { action: "advance", instructions: "x".repeat(TASK_INSTRUCTIONS_LIMIT + 1) },
  ],
]

test.each(INVALID_ARGUMENTS)(
  "the task tool refuses %s with an ok:false result instead of throwing",
  async (_label, args) => {
    const root = await scratch()
    const parts = createClaudeHost(engineConfig(root, SESSION_ID))
    const unload = await withStateHome("claude-task-tool-state-", () =>
      startMakina(parts.host, { log: () => undefined }),
    )
    try {
      const task = parts.tools().find((tool) => tool.name === "task")
      expect(task).toBeDefined()
      const result = await task?.execute(args, {
        [SESSION_ID_FIELD]: SESSION_ID,
        signal: new AbortController().signal,
      })
      const framed = JSON.parse(result?.content ?? "null")
      expect(framed.ok).toBe(false)
      expect(framed.error).toContain("refused:")
    } finally {
      await unload()
    }
  },
)
