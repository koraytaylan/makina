import { mkdir, writeFile } from "node:fs/promises"
import { isAbsolute, join, relative, resolve } from "node:path"
import process from "node:process"
import type { CommandEditor, CommandInvocation } from "@opencode/plugin/promise/command"
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"
import type { ToolEditor } from "@opencode/plugin/promise/tool"
import { approvePlan, startPlanAuthor } from "./author.ts"
import { LockHeldError } from "./checkpoint.ts"
import { parseFactoryConfig, readFactoryConfigText } from "./config.ts"
import { editedConfig } from "./configEdit.ts"
import { errorMessage } from "./errorMessage.ts"
import { runFactory } from "./factory.ts"
import { isGitRepo, repositoryRoot } from "./git.ts"
import { ignoreMessage } from "./noop.ts"
import {
  approveCommandPrefixPattern,
  authorCommandPrefixPattern,
  commandPrefixPattern,
} from "./patterns.ts"
import { loadPlan, validatePlan } from "./plan.ts"
import { resolvePlanDir } from "./resolvePlanDir.ts"
import { notifier, roleMilestone, type SessionApi, takeActivityWarnings } from "./sessions.ts"

type CommandMode = "steer" | "queue"
type Log = (message: string) => void

/** Install the server-side tools and commands exposed by the Makina plugin. */
export async function setupMakina(context: PluginContext): Promise<void> {
  const api: SessionApi = context.session
  const log = ignoreMessage as Log
  await registerServerTools(context, log)
  await registerCommands(context, api, log)
  log(
    "loaded: /makina-plan, /makina-plan-approve, /makina-implement, makina_validate_plan, makina_config (server); /makina-config runs from the TUI plugin)",
  )
}

async function registerServerTools(context: PluginContext, log: Log): Promise<void> {
  await context.tool.transform((editor) => {
    editor.namespace({ name: "makina", description: "Makina plan factory tooling" })
    addValidatePlanTool(editor)
    addConfigTool(editor, context, log)
  })
}

function addValidatePlanTool(editor: ToolEditor): void {
  editor.add({
    name: "validate_plan",
    description:
      "Validate a drafted Makina-style plan directory against the authoring contract (layout, PLAN.md and task frontmatter, the task and plan-level DAGs, architecture declarations, invariant closure, grain). Returns every independent issue at once; ok=true means the plan would publish.",
    input: {
      type: "object",
      properties: {
        path: { type: "string", description: "Plan directory, absolute or relative to root" },
        root: { type: "string", description: "Repository root used to resolve a relative path" },
      },
      required: ["path"],
      additionalProperties: false,
    },
    options: { namespace: "makina" },
    execute: validatePlanTool,
  })
}

/** Resolve a draft path and encode validation issues, including filesystem errors, as tool content. */
async function validatePlanTool(rawInput: unknown): Promise<{ content: string }> {
  const input = (rawInput ?? {}) as { path?: unknown; root?: unknown }
  if (typeof input.path !== "string") {
    return toolResult({ ok: false, issues: ["path is required"] })
  }
  const path = resolve(typeof input.root === "string" ? input.root : process.cwd(), input.path)
  try {
    const { plan, issues } = await validatePlan(path)
    return toolResult(
      plan ? { ok: true, slug: plan.slug, tasks: plan.tasks.length } : { ok: false, issues },
    )
  } catch (error) {
    return toolResult({ ok: false, issues: [errorMessage(error)] })
  }
}

function addConfigTool(editor: ToolEditor, context: PluginContext, log: Log): void {
  editor.add({
    name: "config",
    description:
      "Read or change this repository's makina factory settings (.makina/factory.toml). action=get returns the parsed config (or its validation error); action=set applies only the provided values — base_branch, land_strategy, and concurrency — validates the result fail-closed, and writes the file only when it parses.",
    input: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["get", "set"] },
        root: { type: "string", description: "Repository root (absolute path)" },
        values: {
          type: "object",
          properties: {
            base_branch: { type: "string" },
            land_strategy: { type: "string", enum: ["squash", "merge"] },
            concurrency: { type: "integer", minimum: 1 },
          },
          additionalProperties: false,
        },
      },
      required: ["action", "root"],
      additionalProperties: false,
    },
    options: { namespace: "makina" },
    execute: (input) => configTool(context, log, input),
  })
}

/** Read validated defaults or edit repository settings; writes require an absolute Git checkout path. */
async function configTool(
  context: PluginContext,
  log: Log,
  rawInput: unknown,
): Promise<{ content: string }> {
  const input = (rawInput ?? {}) as {
    action?: unknown
    root?: unknown
    values?: Record<string, unknown>
  }
  const invalid = validateConfigInput(input)
  if (invalid) {
    return toolResult({ ok: false, error: invalid })
  }
  const root = input.root as string
  const action = input.action as "get" | "set"
  const path = join(root, ".makina", "factory.toml")
  const text = await readFactoryConfigText(root)
  if (action === "get") {
    return readConfigTool(text)
  }
  if (!(await isGitRepo(root))) {
    return toolResult({
      ok: false,
      error: `refused: ${root} is not a git repository — the makina factory works inside git repositories only`,
    })
  }
  return writeConfigTool({ log, root, path, text, values: input.values ?? {} })
}

function validateConfigInput(input: {
  action?: unknown
  root?: unknown
  values?: Record<string, unknown>
}): string | undefined {
  if (input.action !== "get" && input.action !== "set") {
    return "action must be 'get' or 'set'"
  }
  if (typeof input.root !== "string") {
    return "root (repository root) is required"
  }
  if (!isAbsolute(input.root)) return "root must be an absolute repository path"
  if (
    input.values !== undefined &&
    (typeof input.values !== "object" || input.values === null || Array.isArray(input.values))
  ) {
    return "values must be an object"
  }
}

function readConfigTool(text: string): { content: string } {
  try {
    return toolResult({ ok: true, exists: text !== "", config: parseFactoryConfig(text) })
  } catch (error) {
    return toolResult({ ok: false, exists: text !== "", error: errorMessage(error) })
  }
}

/** Reject unknown editor keys and invalid settings before writing TOML; never create a commit. */
async function writeConfigTool(options: {
  log: Log
  root: string
  path: string
  text: string
  values: Record<string, unknown>
}): Promise<{ content: string }> {
  const { log, root, path, text, values } = options
  const unknown = Object.keys(values).find(
    (key) => !["base_branch", "land_strategy", "concurrency"].includes(key),
  )
  if (unknown) {
    return toolResult({ ok: false, error: `unknown setting '${unknown}'` })
  }
  try {
    const edited = editedConfig(text, values as never)
    await mkdir(join(root, ".makina"), { recursive: true })
    const output = edited.text.endsWith("\n") ? edited.text : `${edited.text}\n`
    await writeFile(path, output)
    log(`config updated in ${root}`)
    return toolResult({ ok: true, config: edited.config })
  } catch (error) {
    return toolResult({ ok: false, error: errorMessage(error) })
  }
}

function toolResult(value: unknown): { content: string } {
  return { content: JSON.stringify(value) }
}

async function registerCommands(context: PluginContext, api: SessionApi, log: Log): Promise<void> {
  await context.command.transform((editor) => {
    addImplementCommand(editor, context, api, log)
    addPlanCommand(editor, context, api, log)
    addApprovalCommand(editor, context, api, log)
  })
}

function addImplementCommand(
  editor: CommandEditor,
  context: PluginContext,
  api: SessionApi,
  log: Log,
): void {
  editor.add({
    name: "makina-implement",
    description:
      "Coordinate a Makina plan in this chat: parallel task-slug orchestrators delegate to nested developer, reviewer, and architect subagents and report upwards.",
    execute: (input) => implementCommand(context, api, log, input),
  })
}

/** Execute the selected plan and relay one framed outcome using the command's original delivery mode. */
async function implementCommand(
  context: PluginContext,
  api: SessionApi,
  log: Log,
  input: CommandInvocation,
): Promise<void> {
  const mode = input.delivery ?? "steer"
  const raw = (input.prompt.text ?? "").trim().replace(commandPrefixPattern, "").trim()
  const notify = notifier(api, input.sessionID, log)
  if (raw === "") {
    await notify.report(
      "Usage: /makina-implement <plan-dir> — e.g. /makina-implement docs/plans/0001-add-math-module, or /makina-implement 1",
      mode,
    )
    return
  }
  let report: string
  try {
    const run = await prepareFactoryRun({
      context,
      api,
      log,
      sessionId: input.sessionID,
      raw,
      mode,
    })
    const outcome = await runFactory(run.dependencies)
    log(`done: ${outcome.split("\n")[0]}`)
    report = `Makina factory report for ${run.planPath}:\n\n${outcome}`
  } catch (error) {
    await reportFactoryFailure({ api, log, sessionId: input.sessionID, mode, error })
    return
  }
  try {
    await notify.report(report, mode)
  } catch (error) {
    // Delivery cannot turn a successful landing into a reported factory failure.
    await roleMilestone(
      api,
      input.sessionID,
      `${report}\n\nFinal-report relay unavailable: ${errorMessage(error)}`,
      { stage: "report", deliveryFailed: true },
    )
    const warnings = takeActivityWarnings(api, input.sessionID)
    if (!api.synthetic || warnings.length > 0)
      throw new Error(`${report}\n\nFinal-report delivery failed: ${errorMessage(error)}`, {
        cause: error,
      })
  }
}

/** Bind validated plan/config inputs to the invoking repository and a fail-closed model lookup. */
async function prepareFactoryRun(options: {
  context: PluginContext
  api: SessionApi
  log: Log
  sessionId: string
  raw: string
  mode: CommandMode
}): Promise<{
  planPath: string
  dependencies: Parameters<typeof runFactory>[0]
}> {
  const { context, api, log, sessionId, raw, mode } = options
  const root = await sessionDirectory(api, sessionId)
  const planDir = await resolvePlanDir(root, raw)
  const configText = await readFactoryConfigText(root)
  const config = parseFactoryConfig(configText)
  const plan = await loadPlan(planDir)
  plan.relPath = relative(root, planDir)
  log(
    `run: plan ${plan.relPath} in ${root} (base ${config.baseBranch}, concurrency ${config.concurrency}, ${config.gates.length} gate(s))`,
  )
  return {
    planPath: plan.relPath,
    dependencies: {
      api,
      root,
      plan,
      config,
      invokingSessionID: sessionId,
      delivery: mode,
      log,
      modelExists: async (ref, directory) => {
        const output = await context.model.list({ location: { directory } }).catch(() => undefined)
        return (output?.data ?? []).some(
          (model) =>
            model.enabled &&
            model.providerID === ref.providerID &&
            model.id === ref.id &&
            (!ref.variant || model.variants.some((variant) => variant.id === ref.variant)),
        )
      },
    },
  }
}

async function reportFactoryFailure(options: {
  api: SessionApi
  log: Log
  sessionId: string
  mode: CommandMode
  error: unknown
}): Promise<void> {
  const { api, log, sessionId, mode, error } = options
  if (error instanceof LockHeldError) {
    await notifier(api, sessionId, log).report(
      `Makina factory refused to start: ${error.message}`,
      mode,
    )
    return
  }
  log(`error: ${String(error)}`)
  await notifier(api, sessionId, log).report(`Makina factory failed: ${errorMessage(error)}`, mode)
}

function addPlanCommand(
  editor: CommandEditor,
  context: PluginContext,
  api: SessionApi,
  log: Log,
): void {
  editor.add({
    name: "makina-plan",
    description:
      "Author a new Makina-style plan for an objective right here in this conversation; the draft stays outside the repository until approved.",
    execute: (input) => authorCommand(context, api, log, input),
  })
}

/** Hand authoring to the invoking conversation without publishing or implementing its draft. */
async function authorCommand(
  _context: PluginContext,
  api: SessionApi,
  log: Log,
  input: CommandInvocation,
): Promise<void> {
  const mode = input.delivery ?? "steer"
  const objective = (input.prompt.text ?? "").trim().replace(authorCommandPrefixPattern, "").trim()
  if (objective === "") {
    await notifier(api, input.sessionID, log).report(
      "Usage: /makina-plan <objective> — e.g. /makina-plan add a retry budget to the HTTP client",
      mode,
    )
    return
  }
  try {
    await startPlanAuthor({
      api,
      root: await sessionDirectory(api, input.sessionID),
      invokingSessionID: input.sessionID,
      objective,
      delivery: mode,
      log,
    })
  } catch (error) {
    log(`plan command failed: ${String(error)}`)
    await notifier(api, input.sessionID, log).report(
      `Makina plan authoring failed: ${errorMessage(error)}`,
      mode,
    )
  }
}

function addApprovalCommand(
  editor: CommandEditor,
  context: PluginContext,
  api: SessionApi,
  log: Log,
): void {
  editor.add({
    name: "makina-plan-approve",
    description:
      "Approve a staged plan draft: validate it fail-closed, publish it under docs/plans/, and commit it; implementation is not started.",
    execute: (input) => approvalCommand(context, api, log, input),
  })
}

/** Publish the explicitly selected draft and relay its outcome; implementation remains separate. */
async function approvalCommand(
  _context: PluginContext,
  api: SessionApi,
  log: Log,
  input: CommandInvocation,
): Promise<void> {
  const mode = input.delivery ?? "steer"
  const arg = (input.prompt.text ?? "").trim().replace(approveCommandPrefixPattern, "").trim()
  try {
    const root = await sessionDirectory(api, input.sessionID)
    const report = await approvePlan({ root, arg, log })
    log(`plan approval finished: ${report.split("\n")[0]}`)
    await notifier(api, input.sessionID, log).report(report, mode)
  } catch (error) {
    log(`plan approval failed: ${String(error)}`)
    await notifier(api, input.sessionID, log).report(
      `Makina plan approval failed: ${errorMessage(error)}`,
      mode,
    )
  }
}

/** Resolve supported host location shapes to a checkout root; missing metadata refuses the command. */
async function sessionDirectory(api: SessionApi, sessionId: string): Promise<string> {
  const info = (await api.get({ sessionID: sessionId })) as {
    location?: { directory?: string } | string
    directory?: { directory?: string }
  }
  const directory =
    typeof info.location === "string"
      ? info.location
      : (info.location?.directory ?? info.directory?.directory)
  if (!directory) throw new Error("cannot determine the session's repository directory")
  return repositoryRoot(directory)
}
