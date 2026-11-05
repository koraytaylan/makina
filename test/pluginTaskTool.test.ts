import { expect, test } from "bun:test"
import { SESSION_ID_FIELD } from "../src/externalKeys.ts"
import { noop } from "../src/noop.ts"
import { startMakina } from "../src/plugin.ts"
import { TASK_INSTRUCTIONS_LIMIT } from "../src/taskOrchestratorTypes.ts"
import { withStateHome } from "./env.ts"
import { scratchDirectories } from "./execution.ts"
import { makinaHost } from "./pluginHooks.ts"
import { retainingSessionApi } from "./sessionApi.ts"

const scratch = scratchDirectories("plugin-task-tool-")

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

/** A session API whose every role call fails the test: a refused call must spawn nothing. */
function noRoleApi(root: string) {
  const unexpected = () => Promise.reject(new Error("a refused task call reached a role"))
  return retainingSessionApi(root, { create: unexpected, prompt: unexpected })
}

test.each(INVALID_ARGUMENTS)(
  "the task tool refuses %s with an ok:false result instead of throwing",
  async (_label, args) => {
    const root = await scratch()
    const { host, tools } = makinaHost(noRoleApi(root), root)
    const unload = await withStateHome("plugin-task-tool-state-", () =>
      startMakina(host, { log: noop }),
    )
    try {
      const result = await tools.get("task")?.execute(args, {
        [SESSION_ID_FIELD]: "main",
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

test("a host that drives its own stages registers no task tool, and only that one", async () => {
  const root = await scratch()
  const coordinated = makinaHost(noRoleApi(root), root)
  const driven = makinaHost(noRoleApi(root), root)
  const unloads = await withStateHome("plugin-task-tool-state-", () =>
    Promise.all([
      startMakina(coordinated.host, { log: noop }),
      startMakina({ ...driven.host, drivesStages: true }, { log: noop }),
    ]),
  )
  try {
    const names = (tools: ReadonlyMap<string, unknown>) => [...tools.keys()]
    expect(names(driven.tools)).toEqual(names(coordinated.tools).filter((name) => name !== "task"))
    expect(names(coordinated.tools)).toContain("task")
  } finally {
    await Promise.all(unloads.map((unload) => unload()))
  }
})
