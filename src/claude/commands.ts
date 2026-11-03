/**
 * The Phase 4 mod commands of the Claude Code engine. The mod forwards each command's raw argument
 * text through the host_command bridge tool, and the engine answers with the text the person sees,
 * so a command spends no model turn. Each command reuses the core's own primitives. Destructive
 * commands act only with an explicit --yes, since the mod API exposes no confirmation dialog.
 */

import { basename } from "node:path"
import { requestStop } from "../checkpoint.ts"
import {
  loadFactoryConfig,
  MODEL_ROLES,
  type ModelRole,
  readFactoryConfigText,
  writeFactoryConfigText,
} from "../config.ts"
import { editedConfig } from "../configEdit.ts"
import { editedAllRoleModels, editedRoleModel } from "../configModelEdit.ts"
import { checkoutRoot, loadDashboardPlans } from "../dashboard.ts"
import { errorMessage, refusalReason } from "../errorMessage.ts"
import { excerpt } from "../excerpt.ts"
import { initializeMakina } from "../init.ts"
import { INHERIT_MODEL, ROLE_LABELS } from "../modelPicker.ts"
import { resolvePlanDir } from "../resolvePlanDir.ts"
import { approvalMarkers, liveFactoryPlans, markerTargetEnded, runMarker } from "../stopControl.ts"
import {
  type BridgeRefusalReason,
  bridgeRefusal,
  type HostCommandResult,
  MAX_COMMAND_TEXT_CHARS,
} from "./bridgeProtocol.ts"
import {
  argumentWords,
  CLAUDE_COMMAND_CATALOG,
  type ClaudeCommandName,
  CONFIRM_FLAG,
} from "./commandCatalog.ts"
import { dashboardSummaryText } from "./dashboardSummary.ts"
import { claudeModelRefusal, parseClaudeModelReference } from "./sessionModel.ts"

/** Where a command runs: the directory the engine was launched in. */
interface CommandContext {
  readonly projectDir: string
}

/** A command's run: its raw argument text and context in, the text the person sees out. */
type CommandRun = (args: string, context: CommandContext) => Promise<string>

/**
 * A command that ran but must be reported as a refusal: its reason and the text the person sees,
 * returned verbatim (not prefixed as a thrown failure). Thrown only where nothing was achieved.
 */
class CommandRefusal extends Error {
  readonly reason: BridgeRefusalReason

  constructor(reason: BridgeRefusalReason, message: string) {
    super(message)
    this.name = "CommandRefusal"
    this.reason = reason
  }
}

/** Splits the argument text and separates the --yes confirmation from the rest. */
function parseConfirmation(args: string): { readonly confirmed: boolean; readonly rest: string } {
  const words = argumentWords(args)
  return {
    confirmed: words.includes(CONFIRM_FLAG),
    rest: words.filter((word) => word !== CONFIRM_FLAG).join(" "),
  }
}

/** Refuses any argument text a command does not accept; empty text is accepted. */
function requireNoArguments(rest: string, usage: string): void {
  if (rest !== "") {
    throw new Error(
      `unexpected argument "${excerpt(rest, MAX_COMMAND_TEXT_CHARS)}"; usage: ${usage}`,
    )
  }
}

/** Whether a word names one of the factory roles that take a model override. */
function isModelRole(word: string): word is ModelRole {
  return (MODEL_ROLES as readonly string[]).includes(word)
}

/** The folder argument as initializeMakina takes it: undefined when the person named none. */
function folderOrUndefined(folder: string): string | undefined {
  if (folder === "") {
    return undefined
  }
  return folder
}

/** Initializes this folder or the given path, and tells the person where to restart Claude Code. */
async function runInit(args: string, context: CommandContext): Promise<string> {
  const folder = args.trim()
  const { directory, report } = await initializeMakina(
    context.projectDir,
    folderOrUndefined(folder),
    "direct",
  )
  return `${report}\nClaude Code cannot move this session; restart it in ${directory} to continue there.`
}

/** One marker's report line, and whether its stop marker was written or its request failed. */
interface StopLine {
  readonly text: string
  readonly written: boolean
  readonly failed: boolean
}

/**
 * Requests a stop for every live run and plan approval; without --yes it only names them. A stop
 * that wrote no marker is a refusal (nothing stopped, or every request failed), and a partial stop
 * succeeds while naming each target whose marker failed.
 */
async function runStop(args: string, context: CommandContext): Promise<string> {
  const { confirmed, rest } = parseConfirmation(args)
  requireNoArguments(rest, "/makina-stop [--yes]")
  const root = await checkoutRoot(context.projectDir)
  const listing = await liveFactoryPlans(root)
  const markers = [
    ...listing.plans.map((plan) => runMarker(root, plan, [])),
    ...listing.markers,
    ...(await approvalMarkers(root)),
  ]
  if (markers.length === 0) {
    throw new CommandRefusal(
      "nothing-to-stop",
      "Nothing relevant is running; no Makina runs or plan approvals were stopped.",
    )
  }
  const labels = markers.map((marker) => marker.label).join(", ")
  if (!confirmed) {
    return `Stopping would request a stop for: ${labels}. Run /makina-stop --yes to stop them.`
  }
  const outcomes = await Promise.all(
    markers.map(async (marker): Promise<StopLine> => {
      const result = await marker.request().then(
        (): PromiseSettledResult<unknown> => ({ status: "fulfilled", value: undefined }),
        (reason: unknown): PromiseSettledResult<unknown> => ({ status: "rejected", reason }),
      )
      if (result.status === "fulfilled") {
        return { text: `stop requested for ${marker.label}`, written: true, failed: false }
      }
      if (await markerTargetEnded(marker, result)) {
        return { text: `already finished: ${marker.label}`, written: false, failed: false }
      }
      return {
        text: `stop failed for ${marker.label}: ${errorMessage(result.reason)}`,
        written: false,
        failed: true,
      }
    }),
  )
  const lines = outcomes.map((outcome) => outcome.text).join("\n")
  if (!outcomes.some((outcome) => outcome.written)) {
    if (outcomes.some((outcome) => outcome.failed)) {
      throw new CommandRefusal("command-failed", lines)
    }
    throw new CommandRefusal("nothing-to-stop", lines)
  }
  return `${lines}\nRole sessions honor the stop markers; landed work is preserved.`
}

/** Requests a stop for one named run; the plan argument is required, so a bare command never stops anything. */
async function runStopPlan(args: string, context: CommandContext): Promise<string> {
  const raw = args.trim()
  if (raw === "") {
    return "Usage: /makina-stop-plan <plan>, for example /makina-stop-plan 1"
  }
  const root = await checkoutRoot(context.projectDir)
  const slug = basename(await resolvePlanDir(root, raw))
  await requestStop(root, slug, "chat")
  return `Stop requested for ${slug}: role sessions honor the stop marker and landed work is preserved.`
}

/** Shows the factory settings, or sets one of them as `<key> <value>`. */
async function runConfig(args: string, context: CommandContext): Promise<string> {
  const root = await checkoutRoot(context.projectDir)
  const trimmed = args.trim()
  if (trimmed === "") {
    const config = await loadFactoryConfig(root)
    return [
      `base_branch = ${config.baseBranch}`,
      `land_strategy = ${config.landStrategy}`,
      `concurrency = ${config.concurrency}`,
    ].join("\n")
  }
  const [key = "", ...valueWords] = argumentWords(trimmed)
  if (valueWords.length === 0) {
    return "Usage: /makina-config <base_branch|land_strategy|concurrency> <value>"
  }
  const value = valueWords.join(" ")
  const values = { [key]: settingValue(key, value) }
  const text = await readFactoryConfigText(root)
  const next = editedConfig(text, values).text
  if (next === text) {
    return `${key} is already ${value}; nothing changed.`
  }
  await writeFactoryConfigText(root, next)
  return `${key} set to ${value}.`
}

/** A setting's value as the config editor takes it: concurrency is a number, the others are text. */
function settingValue(key: string, value: string): number | string {
  if (key === "concurrency") {
    return Number(value)
  }
  return value
}

/** Sets one role's model as `<model>#<effort>`, or restores inheritance with `inherit`. */
async function runModel(args: string, context: CommandContext): Promise<string> {
  const [role = "", reference = "", ...extra] = argumentWords(args)
  const usage = "/makina-model <role> <model-and-effort or inherit>"
  if (role === "" || reference === "" || extra.length > 0) {
    return `Usage: ${usage}`
  }
  if (!isModelRole(role)) {
    throw new Error(`unknown role "${role}"; roles are ${MODEL_ROLES.join(", ")}`)
  }
  const model = modelOrNull(reference, role)
  const root = await checkoutRoot(context.projectDir)
  const text = await readFactoryConfigText(root)
  const next = editedRoleModel(text, role, model)
  if (next === text) {
    return `${ROLE_LABELS[role]} model is already ${model ?? "inherited"}; nothing changed.`
  }
  await writeFactoryConfigText(root, next)
  return `${ROLE_LABELS[role]} model set to ${model ?? "the main chat model"}; the chat model is unchanged.`
}

/** The override a model argument names: null for inherit, otherwise the reference the grammar must accept. */
function modelOrNull(reference: string, role: ModelRole): string | null {
  if (reference === INHERIT_MODEL) {
    return null
  }
  return claudeReference(reference, role)
}

/** The reference as written when the grammar accepts it, otherwise the refusal naming the role. */
function claudeReference(reference: string, role: ModelRole): string {
  if (parseClaudeModelReference(reference) === undefined) {
    throw new Error(claudeModelRefusal(reference, ROLE_LABELS[role]))
  }
  return reference
}

/** Removes every role model override so all roles inherit the main chat model; needs --yes. */
async function runModelReset(args: string, context: CommandContext): Promise<string> {
  const { confirmed, rest } = parseConfirmation(args)
  requireNoArguments(rest, "/makina-model-reset [--yes]")
  const root = await checkoutRoot(context.projectDir)
  const text = await readFactoryConfigText(root)
  const next = editedAllRoleModels(text)
  if (next === text) {
    return "No role model preferences to remove; every role already inherits the main chat model."
  }
  if (!confirmed) {
    return "Resetting removes every role model override, so each role would inherit the main chat model. Run /makina-model-reset --yes to reset."
  }
  await writeFactoryConfigText(root, next)
  return "All roles use the main chat model now; the chat model is unchanged."
}

/** The /makina summary: the checkout's plans as text, one header line and one line per plan. */
async function runSummary(args: string, context: CommandContext): Promise<string> {
  requireNoArguments(args.trim(), "/makina")
  const root = await checkoutRoot(context.projectDir)
  return dashboardSummaryText(await loadDashboardPlans(root))
}

/** The run of each mod command, keyed by its catalog name, so a name without a run fails to compile. */
const COMMAND_RUNS: Record<ClaudeCommandName, CommandRun> = {
  "makina-init": runInit,
  "makina-stop": runStop,
  "makina-stop-plan": runStopPlan,
  "makina-config": runConfig,
  "makina-model": runModel,
  "makina-model-reset": runModelReset,
  makina: runSummary,
}

/** Whether a name is one the catalog registers, so the engine serves it. */
function isClaudeCommandName(name: string): name is ClaudeCommandName {
  return CLAUDE_COMMAND_CATALOG.some((spec) => spec.name === name)
}

/**
 * Runs one command by name for the host_command bridge tool. An unknown name is a refusal, and a
 * thrown failure becomes a command-failed refusal naming the command, so nothing escapes as a throw.
 */
async function runHostCommand(
  context: CommandContext,
  name: string,
  args: string,
): Promise<HostCommandResult> {
  if (!isClaudeCommandName(name)) {
    return bridgeRefusal("unknown-command", `no makina command named ${name}`)
  }
  try {
    const text = await COMMAND_RUNS[name](args, context)
    return { ok: true, text: excerpt(text, MAX_COMMAND_TEXT_CHARS) }
  } catch (error) {
    if (error instanceof CommandRefusal) {
      return bridgeRefusal(error.reason, excerpt(error.message, MAX_COMMAND_TEXT_CHARS))
    }
    return bridgeRefusal(
      "command-failed",
      `/${name} did not run: ${refusalReason(errorMessage(error))}`,
    )
  }
}

export type { CommandContext }
export { runHostCommand }
