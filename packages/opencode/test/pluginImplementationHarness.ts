import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { backgroundRunKey, backgroundRunOutcome } from "@makina/core/backgroundRun.ts"
import { IMPLEMENT_COMMAND_NAME, STOP_PLAN_COMMAND_TEXT } from "@makina/core/commandText.ts"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { fixtureScratchRoot } from "@makina/core/execution.ts"
import { PROVIDER_ID_KEY, SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { MAX_TASK_TOUCHES } from "@makina/core/planTaskGrain.ts"
import type { MakinaSetupOptions, MakinaTool } from "@makina/core/pluginContract.ts"
import { initTestRepository, removeFixtures } from "@makina/core/test/execution.ts"
import type { ToolContext, Info as ToolInfo } from "@opencode/plugin/promise/tool"
import { setupMakina } from "../src/plugin.ts"
import { type CommandSessions, RESULT_SLUG } from "./commandSessions.ts"
import { pluginRegistry, withPluginHooks } from "./pluginHooks.ts"

/**
 * Each scenario drives plugin load, admission, auto-repair and resume through real
 * repositories; bun's 5 s default fails them on wall-clock time under a loaded host.
 */
export const IMPLEMENTATION_TEST_TIMEOUT_MS = 30_000

/** Fast caps and a task proof no work can pass, so the run fails once its retries are spent. */
export const FAILING_PROOF_SETTINGS =
  '[caps]\nagent_retries = 1\nagent_retry_backoff_ms = 1\ndeveloper_retries = 1\n[[gates]]\nname = "proof"\nscope = "task"\ncommand = "false"\n'
/** The fixture's passable task proof. */
export const PASSING_PROOF_SETTINGS =
  '[[gates]]\nname = "proof"\nscope = "task"\ncommand = "test -f src/result.ts"\n'
/** An architecture record with the feasibility table an implementation-ready plan needs. */
export const READY_ARCHITECTURE =
  "# Architecture\n\n## Invariants\n\nNone — no shared invariants.\n\n## Feasibility\n\n| task | constraints and sources | compatibility witness | preflight check |\n|---|---|---|---|\n| result | One new module with no shared state | The baseline tree has no whitespace errors | baseline |\n\n## State\n\nNone — no state.\n\n## Untrusted inputs\n\nNone — no input.\n"
/** An architecture record without a feasibility table, enough for every run except a repair. */
export const PLAIN_ARCHITECTURE =
  "# Architecture\n\n## Invariants\n\nNone — no shared invariants.\n\n## State\n\nNone — no state.\n\n## Untrusted inputs\n\nNone — no input.\n"
/** The baseline preflight an implementation-ready plan declares, matching {@link READY_ARCHITECTURE}. */
export const READY_PREFLIGHT = 'preflight_checks: [{name: baseline, command: "git diff --check"}]\n'

export const EXPECTED_ROLE_CHILDREN = 2
export const AUTO_RESUME_POLLS = 200
export const AUTO_RESUME_POLL_MS = 25
/** A lock-wait budget that a still-held lock exhausts within a few milliseconds. */
export const TINY_LOCK_WAIT = { retries: 2, baseDelayMs: 5, maxDelayMs: 10 }
/** A lock-wait budget whose first retry delay far outlasts the test timeout unless an unload cuts it short. */
export const LONG_LOCK_WAIT = { retries: 2, baseDelayMs: 600_000, maxDelayMs: 600_000 }
/** Time for an auto-resume to probe its held lock and enter the first retry delay. */
export const LOCK_WAIT_ENTRY_MS = 250
/** Longer than the plugin's first lock retry delays, so a held lock is observed while waiting. */
export const LOCK_HOLD_MS = 800
/** Polls the anchor test spends waiting for the run's anchor to be admitted. */
export const ANCHOR_POLLS = 200
export const ANCHOR_POLL_MS = 10
/** Width of the numeric prefix that names a plan's workstream. */
export const PLAN_NUMBER_LENGTH = 4
/** Global planning owner registry shared by every plugin instance in this process. */
export const PLANNING_REGISTRY_KEY = Symbol.for("opencode-makina.planning-owners")
/** Margin past the staleness window, so the lock's owner is inspected rather than trusted. */
export const STALE_LOCK_MARGIN_MS = 60_000
/** Directory prefix of each command test's private `XDG_STATE_HOME`. */
export const COMMAND_STATE_PREFIX = "makina-command-state-"
/** Unload hooks of every plugin instance a test set up; each runs at most once. */
export const disposers = new Set<() => Promise<void>>()
export let root = ""

/** Real Git fixture with one approved packet and a host-run proof, optionally with other factory settings. */
export async function repository(
  settings = PASSING_PROOF_SETTINGS,
  readiness = { preflight: "", architecture: PLAIN_ARCHITECTURE },
): Promise<void> {
  await mkdir(fixtureScratchRoot(), { recursive: true })
  root = await mkdtemp(join(fixtureScratchRoot(), "makina-command-"))
  const plan = join(root, "docs/plans/0001-result")
  await mkdir(join(plan, "tasks"), { recursive: true })
  await mkdir(join(root, "src"))
  await mkdir(join(root, ".makina"))
  await writeFile(join(root, ".gitignore"), "/.makina/factory/\n")
  await writeFile(join(root, ".makina/factory.toml"), `base_branch = "main"\n${settings}`)
  await writeFile(
    join(plan, "PLAN.md"),
    `---\ntoolchains: [bun, git]\nobjective: Create the result module\ndepends_on: []\nstatus: todo\n${readiness.preflight}checks: [{name: integration-whitespace, command: "git diff --check"}]\nexecution_checks: [{name: execution, tasks: [result], role: developer, operations: [edit], command: "git diff --check"}, {name: integration-execution, tasks: ["$integration"], role: architect, command: "git diff --check"}]\n---\n# Result\n`,
  )
  await writeFile(join(plan, "ARCHITECTURE.md"), readiness.architecture)
  await writeFile(join(plan, "STATUS.md"), "---\nstatus: todo\n---\nNot started\n")
  await writeFile(
    join(plan, "tasks/0101-result.md"),
    `---
id: result
title: Create result module
workstream: "0001"
kind: task
depends_on: []
gated: false
touches: [src/result.ts]
status: todo
merged_as: ""
checks: [{name: whitespace, command: "git diff --check"}]
---
# Create result module

**Steps:**
1. Create src/result.ts exporting result.

- **Done when:** \`test -f src/result.ts\` exits 0.
`,
  )
  await initTestRepository(root)
  await commitAll(root, "chore: fixture")
}

export async function command(
  api: CommandSessions,
  enabled = true,
  catalog: () => Promise<unknown> = async () => ({
    data: [{ [PROVIDER_ID_KEY]: "test", id: "chosen", enabled, variants: [] }],
  }),
  host: { directory?: string; setup?: MakinaSetupOptions } = {},
) {
  const { directory = root, setup = {} } = host
  const { context, commands, tools } = pluginRegistry({
    session: api,
    location: { directory },
    model: { list: catalog },
  })
  const hooks = withPluginHooks(context)
  const instance = Promise.withResolvers<() => Promise<void>>()
  latestInstanceUnload = instance.promise
  const unload = await setupMakina(hooks.context, setup)
  instance.resolve(unload)
  let unloading: Promise<void> | undefined
  const dispose = (): Promise<void> => {
    unloading ??= unload()
    return unloading
  }
  disposers.add(dispose)
  const selected = commands.get(IMPLEMENT_COMMAND_NAME)
  if (!selected) {
    throw new Error("implementation command missing")
  }
  const tool = tools.get("implement")
  if (!tool) {
    throw new Error("factory tool missing")
  }
  const stop = commands.get(STOP_PLAN_COMMAND_TEXT.name)
  if (!stop) {
    throw new Error("stop command missing")
  }
  return { command: selected, tool, stop, dispose, commands, tools, shell: hooks.shell }
}

export async function executeFactory(
  tool: ToolInfo | MakinaTool,
  options: { input?: unknown; signal?: AbortSignal } = {},
): Promise<string> {
  const result = await tool.execute(options.input ?? { plan: "1" }, {
    [SESSION_ID_FIELD]: "parent",
    signal: options.signal ?? new AbortController().signal,
    progress: () => Promise.resolve(),
  } as unknown as ToolContext)
  if (typeof result.content !== "string") {
    throw new Error("expected textual factory outcome")
  }
  if (!result.content.startsWith("Makina implementation started")) {
    return result.content
  }
  // The admission notice must describe the dashboard's immediate stop, not a deferred safe stop.
  if (!result.content.includes("Makina dashboard, where the run can be stopped immediately.")) {
    throw new Error(`admission notice misdescribes the dashboard stop: ${result.content}`)
  }
  const outcome = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  if (!outcome) {
    throw new Error("background factory outcome is missing")
  }
  return outcome.catch((error) => `Makina factory failed: ${errorMessage(error)}`)
}

/** The fixture's task record, and its touches widened past the junior-task bounds. */
export const RESULT_TASK_PATH = "docs/plans/0001-result/tasks/0101-result.md"
export const EXACT_TOUCH = "touches: [src/result.ts]"
export const BROAD_TOUCHES = `touches: [${Array.from({ length: MAX_TASK_TOUCHES + 1 }, (_, index) => `src/result${index}.ts`).join(", ")}]`

/** Commit too many touches into the fixture task, so admission refuses the plan for its own defect. */
export async function commitBroadTouches(): Promise<void> {
  const path = join(root, RESULT_TASK_PATH)
  await writeFile(path, (await readFile(path, "utf8")).replace(EXACT_TOUCH, BROAD_TOUCHES))
  await commitAll(root, "docs: broaden the task touches")
}

/** The unload of the most recently created plugin instance, resolved once its setup returns. */
export let latestInstanceUnload: Promise<() => Promise<void>> | undefined

export async function cleanUpCommandFixtures(): Promise<void> {
  // Each instance's unload aborts and drains only the runs it owns.
  await Promise.all([...disposers].map((dispose) => dispose()))
  disposers.clear()
  if (root) {
    await removeFixtures([root])
  }
}

/** The notices the conversation received, as their displayed text. */
export const noticeTexts = (api: CommandSessions): string[] =>
  api.notices.map((notice) => String(notice.description))

export async function invokeAuto(
  implement: Awaited<ReturnType<typeof command>>["command"],
): Promise<void> {
  await implement.execute({
    [SESSION_ID_FIELD]: "parent",
    prompt: { text: `/${IMPLEMENT_COMMAND_NAME}` },
    delivery: "steer",
  } as never)
}
