import { afterEach, expect, test } from "bun:test"
import process from "node:process"
import {
  IMPLEMENT_COMMAND_NAME,
  STOP_PLAN_COMMAND_TEXT,
  STOP_PLAN_DESCRIPTION,
} from "@makina/core/commandText.ts"
import { ACTIVITY_WARNINGS_PREFIX, LOCK_RELEASE_FAILED_PREFIX } from "@makina/core/factory.ts"
import { manualResumeAdvice } from "@makina/core/factoryReport.ts"
import { admissionRepairUnloadedNotice } from "@makina/core/pluginAdmissionRepair.ts"
import {
  clearedResumeAdvice,
  heldResumeAdvice,
  retainedResumeAdvice,
} from "@makina/core/pluginResumeNotices.ts"
import { autoResumePendingNotice } from "@makina/core/pluginRunReport.ts"
import type { ToolCalling } from "@makina/core/types.ts"
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"
import { setupMakina } from "../src/plugin.ts"
import { pluginRegistry, withPluginHooks } from "./pluginHooks.ts"
import { cleanUpPluginFixture } from "./pluginTestHarness.ts"

afterEach(cleanUpPluginFixture)

/**
 * A host whose command registration rejects after every session hook and tool
 * registration succeeded, logging each registration's disposal by name.
 */
function failingCommandContext(log: string[], toolFailure?: Error): PluginContext {
  const handle = (name: string, failure?: Error) => ({
    dispose: () => {
      log.push(name)
      if (failure) {
        return Promise.reject(failure)
      }
      return Promise.resolve()
    },
  })
  let tools = 0
  return {
    session: {
      hook: (name: "context" | "prompt") =>
        Promise.resolve(handle({ context: "holds", prompt: "admissions" }[name])),
    },
    shell: { hook: () => Promise.resolve(handle("shell")) },
    tool: {
      transform: (callback: (editor: unknown) => void) => {
        callback({ namespace: () => undefined, add: () => undefined, update: () => undefined })
        tools += 1
        // The first registration is the session adapter's own verify tool.
        let name: "verify tool" | "makina tools"
        if (tools === 1) {
          name = "verify tool"
        } else {
          name = "makina tools"
        }
        let choice2: Error | undefined
        if (tools === 1) {
          choice2 = undefined
        } else {
          choice2 = toolFailure
        }
        return Promise.resolve(handle(name, choice2))
      },
      hook: () => Promise.resolve(handle("execute check")),
    },
    command: { transform: () => Promise.reject(new Error("command registration failed")) },
  } as unknown as PluginContext
}

test("a failed command registration releases the tools and session hooks it already installed", async () => {
  const log: string[] = []
  await expect(setupMakina(failingCommandContext(log))).rejects.toThrow(
    "command registration failed",
  )
  expect(log).toEqual([
    "makina tools",
    "execute check",
    "verify tool",
    "holds",
    "admissions",
    "shell",
  ])
})

test("a failed setup cleanup keeps both the registration and the cleanup failure", async () => {
  const log: string[] = []
  const failure = await setupMakina(
    failingCommandContext(log, new Error("tool removal failed")),
  ).catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(AggregateError)
  const aggregate = failure as AggregateError
  expect(aggregate.message).toBe("command registration failed")
  expect(String(aggregate.errors[1])).toContain("tool removal failed")
  // The remaining session hooks are still released after the tool removal failed.
  expect(log).toEqual([
    "makina tools",
    "execute check",
    "verify tool",
    "holds",
    "admissions",
    "shell",
  ])
})

test("an auto-resume notice drops the manual resume before trailing activity warnings and lock release notes", () => {
  const slug = "0001-notice"
  const warnings = `${ACTIVITY_WARNINGS_PREFIX}activity delivery unavailable`
  const lockNote = `${LOCK_RELEASE_FAILED_PREFIX}EACCES; remove the stuck lock`
  const autoResume = "deliver its final report to this conversation."
  for (const toolCalling of ["code-mode", "direct"] as const) {
    const report = `stopped safely: reason interrupted: plugin unloaded; ${manualResumeAdvice(toolCalling, slug)}`
    for (const notes of ["", warnings, lockNote, `${warnings}${lockNote}`]) {
      const notice = autoResumePendingNotice(
        toolCalling,
        "docs/plans/0001-notice",
        slug,
        `${report}${notes}`,
      )
      expect({
        toolCalling,
        notes,
        manual: notice.includes(manualResumeAdvice(toolCalling, slug)),
      }).toEqual({ toolCalling, notes, manual: false })
      expect(notice).toContain("stopped safely: reason interrupted: plugin unloaded;")
      expect(notice).toEndWith(`${autoResume}${notes}`)
    }
  }
})

test("an auto-resume notice names the implement step of the host that made it", () => {
  const planPath = "docs/plans/0001-notice"
  const report = "stopped safely: reason x"
  const codeMode = autoResumePendingNotice("code-mode", planPath, "0001-notice", report)
  const direct = autoResumePendingNotice("direct", planPath, "0001-notice", report)
  expect(codeMode).toContain(`run /${IMPLEMENT_COMMAND_NAME} ${planPath} to continue it`)
  expect(direct).toContain(`run the implement tool with plan ${planPath} to continue it`)
  expect(direct).not.toContain(`/${IMPLEMENT_COMMAND_NAME}`)
})

test("held, retained, cleared and repair-unloaded resume notices name each host's implement step", () => {
  const planDir = "docs/plans/0001-notice"
  const notices = (toolCalling: ToolCalling): readonly string[] => [
    heldResumeAdvice(toolCalling, planDir),
    retainedResumeAdvice(toolCalling, planDir, 2),
    clearedResumeAdvice(toolCalling, planDir),
    admissionRepairUnloadedNotice(toolCalling, planDir),
  ]
  for (const text of notices("code-mode")) {
    expect(text).toContain(`/${IMPLEMENT_COMMAND_NAME} ${planDir}`)
    expect(text).not.toContain("the implement tool")
  }
  for (const text of notices("direct")) {
    expect(text).toContain(`the implement tool with plan ${planDir}`)
    expect(text).not.toContain(`/${IMPLEMENT_COMMAND_NAME}`)
  }
})

test("the OpenCode host registers the stop-plan command with its dialog confirmation text", async () => {
  const { context, commands } = pluginRegistry({
    session: { get: () => Promise.resolve({ location: { directory: process.cwd() } }) },
  })
  const disposePlugin = await setupMakina(withPluginHooks(context).context)
  try {
    expect(commands.get(STOP_PLAN_COMMAND_TEXT.name)?.description).toBe(
      `${STOP_PLAN_DESCRIPTION} in a dialog on OpenCode.`,
    )
  } finally {
    await disposePlugin()
  }
})
