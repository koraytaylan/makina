/**
 * The Phase 4 mod commands of the Claude Code engine. The mod forwards each command's raw argument
 * text through the host_command bridge tool, and the engine answers with the text the person sees,
 * so a command spends no model turn. Each command reuses the core's own primitives. Destructive
 * commands act only with an explicit --yes; the mod asks a dialog first in an interactive session
 * (commandConfirm.ts), and it passes --yes on the person's confirmation.
 */

import { basename } from "node:path"
import { requestStop } from "@makina/core/checkpointStop.ts"
import {
  APPROVE_COMMAND_NAME,
  CONFIG_COMMAND_NAME,
  CONFIRM_FLAG,
  IMPLEMENT_COMMAND_NAME,
  INIT_COMMAND_TEXT,
  MODEL_COMMAND_NAME,
  MODEL_RESET_COMMAND_NAME,
  PLAN_COMMAND_NAME,
  PRODUCT_NAME,
  REPAIR_COMMAND_NAME,
  STOP_COMMAND_NAME,
  STOP_PLAN_COMMAND_TEXT,
  STOP_PLAN_EXAMPLE_ARGUMENT,
  SUMMARY_COMMAND_NAME,
  WATCH_COMMAND_TEXT,
} from "@makina/core/commandText.ts"
import { ConfigEditError } from "@makina/core/configEditValues.ts"
import { checkoutRoot, loadDashboardPlans } from "@makina/core/dashboard.ts"
import { appendDiagnostic } from "@makina/core/diagnostics.ts"
import { asRefusal, errorMessage, isRefusal } from "@makina/core/errorMessage.ts"
import { excerpt, printableExcerpt, printableLines, printableText } from "@makina/core/excerpt.ts"
import { canonicalPath } from "@makina/core/fsCanonicalPath.ts"
import { initializeMakina } from "@makina/core/init.ts"
import {
  journalEvent,
  journalFailure,
  journalPointer,
  reportedFailure,
} from "@makina/core/journal.ts"
import { resolvePlanDir } from "@makina/core/resolvePlanDir.ts"
import { stopFailureCause } from "@makina/core/stopControl.ts"
import {
  approvalMarkers,
  liveFactoryPlans,
  markerTargetEnded,
  modeMarkers,
  runMarker,
} from "@makina/core/stopTargets.ts"
import { runApprove } from "./approveCommand.ts"
import { bridgeRefusal, type HostCommandResult, MAX_COMMAND_TEXT_CHARS } from "./bridgeProtocol.ts"
import {
  CLAUDE_COMMAND_CATALOG,
  type ClaudeCommandName,
  commandLabel,
  commandUsage,
  MOD_REQUEST_COMMAND_NAME,
  parseConfirmation,
  RETRY_TASK_COMMAND_NAME,
} from "./commandCatalog.ts"
import { CommandRefusal } from "./commandRefusal.ts"
import { isCommandName } from "./commandRegistry.ts"
import { type CommandContext, requireNoArguments } from "./commandSupport.ts"
import { dashboardSummaryPages } from "./dashboardSummary.ts"
import { runImplement, runPlan, runRepair, runWatch } from "./directCommands.ts"
import { runModRequest } from "./modRequests.ts"
import { PANE_TITLE } from "./paneModel.ts"
import { runRetryTask } from "./retryTaskCommand.ts"
import { recordRunEvent } from "./runEvents.ts"
import { runConfig, runModel, runModelReset } from "./settingsCommands.ts"

/** A command's run: its raw argument text and context in, the text the person sees out. */
type CommandRun = (args: string, context: CommandContext) => Promise<string>

/** The folder argument as initializeMakina takes it: undefined when the person named none. */
function folderOrUndefined(folder: string): string | undefined {
  if (folder === "") {
    return undefined
  }
  return folder
}

/**
 * Initializes this folder or the given path, and tells the person where to restart Claude Code when
 * the initialized folder is not the one this session already runs in.
 */
async function runInit(args: string, context: CommandContext): Promise<string> {
  const folder = args.trim()
  recordRunEvent("Initializing makina: creating the plan scaffold and its initial commit.")
  const { directory, report } = await initializeMakina(
    context.projectDir,
    folderOrUndefined(folder),
    "direct",
  )
  if (directory === (await canonicalPath(context.projectDir))) {
    return report
  }
  return `${report}\nClaude Code cannot move this session; restart it in ${directory} to continue there.`
}

/** The refusal text of /makina-stop when no run or plan approval is live to stop. */
const NOTHING_LIVE_TEXT = `Nothing relevant is running; no ${PANE_TITLE} runs or plan approvals were stopped.`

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
  requireNoArguments(rest, commandUsage(STOP_COMMAND_NAME))
  const root = await checkoutRoot(context.projectDir)
  const listing = await liveFactoryPlans(root)
  const markers = [
    ...listing.plans.map((plan) => runMarker(root, plan, [])),
    ...listing.markers,
    ...(await approvalMarkers(root)),
    ...(await modeMarkers(root)),
  ]
  if (markers.length === 0) {
    throw new CommandRefusal("nothing-to-stop", NOTHING_LIVE_TEXT)
  }
  const labels = markers.map((marker) => printableText(marker.label)).join(", ")
  if (!confirmed) {
    return `Stopping would request a stop for: ${labels}. Run /${STOP_COMMAND_NAME} ${CONFIRM_FLAG} to stop them.`
  }
  const outcomes = await Promise.all(
    markers.map(async (marker): Promise<StopLine> => {
      const result = await marker.request().then(
        (): PromiseSettledResult<unknown> => ({ status: "fulfilled", value: undefined }),
        (reason: unknown): PromiseSettledResult<unknown> => ({ status: "rejected", reason }),
      )
      if (result.status === "fulfilled") {
        return {
          text: printableText(`stop requested for ${marker.label}`),
          written: true,
          failed: false,
        }
      }
      if (await markerTargetEnded(marker, result)) {
        return {
          text: printableText(`already finished: ${marker.label}`),
          written: false,
          failed: false,
        }
      }
      return {
        text: printableText(`stop failed for ${marker.label}: ${stopFailureCause(result.reason)}`),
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
  return `${lines}\nActive work will be interrupted; landed work is preserved.`
}

/** Requests a stop for one named run; the plan argument is required, so a bare command never stops anything. */
/** A plan the person named that cannot be resolved is a refusal with its own cause, not an unexpected error. */
async function planDirOrRefusal(root: string, raw: string): Promise<string> {
  try {
    return await resolvePlanDir(root, raw)
  } catch (error) {
    throw new Error(asRefusal(errorMessage(error)), { cause: error })
  }
}

/** A stop request that cannot be recorded for a plan is a refusal with its own cause. */
async function requestStopOrRefusal(root: string, slug: string): Promise<void> {
  try {
    await requestStop(root, slug, "chat")
  } catch (error) {
    throw new Error(asRefusal(errorMessage(error)), { cause: error })
  }
}

async function runStopPlan(args: string, context: CommandContext): Promise<string> {
  const raw = args.trim()
  if (raw === "") {
    return `Usage: ${commandUsage(STOP_PLAN_COMMAND_TEXT.name)}, for example /${STOP_PLAN_COMMAND_TEXT.name} ${STOP_PLAN_EXAMPLE_ARGUMENT}`
  }
  const root = await checkoutRoot(context.projectDir)
  const slug = basename(await planDirOrRefusal(root, raw))
  await requestStopOrRefusal(root, slug)
  return `Stop requested for ${slug}: active work will be interrupted and landed work is preserved.`
}

/** The page number /makina takes: a positive whole number, with no argument meaning the first page. */
const SUMMARY_PAGE_PATTERN = /^[1-9]\d*$/u

/**
 * The /makina summary: the checkout's plans as text, one header line and one line per plan. A summary
 * too long for one reply is paged, and /makina [page] shows the page its footer names. Any other
 * argument is refused with the usage line.
 */
async function runSummary(args: string, context: CommandContext): Promise<string> {
  const raw = args.trim()
  if (raw !== "" && !SUMMARY_PAGE_PATTERN.test(raw)) {
    requireNoArguments(raw, commandUsage(SUMMARY_COMMAND_NAME))
  }
  const root = await checkoutRoot(context.projectDir)
  const pages = dashboardSummaryPages(await loadDashboardPlans(root))
  if (raw === "") {
    return pages[0]
  }
  const page = Number(raw)
  if (page > pages.length) {
    throw new Error(
      asRefusal(
        `no page ${excerpt(raw, MAX_COMMAND_TEXT_CHARS)}; the last page is ${pages.length}`,
      ),
    )
  }
  return pages[page - 1]
}

/** The run of each mod command, keyed by its catalog name, so a name without a run fails to compile. */
const COMMAND_RUNS: Record<ClaudeCommandName, CommandRun> = {
  [INIT_COMMAND_TEXT.name]: runInit,
  [STOP_COMMAND_NAME]: runStop,
  [STOP_PLAN_COMMAND_TEXT.name]: runStopPlan,
  [CONFIG_COMMAND_NAME]: runConfig,
  [MODEL_COMMAND_NAME]: runModel,
  [MODEL_RESET_COMMAND_NAME]: runModelReset,
  [SUMMARY_COMMAND_NAME]: runSummary,
  [APPROVE_COMMAND_NAME]: runApprove,
  [PLAN_COMMAND_NAME]: runPlan,
  [IMPLEMENT_COMMAND_NAME]: runImplement,
  [REPAIR_COMMAND_NAME]: runRepair,
  [RETRY_TASK_COMMAND_NAME]: runRetryTask,
  [WATCH_COMMAND_TEXT.name]: runWatch,
}

/** Whether a name is one the catalog registers, so the engine serves it. */
function isClaudeCommandName(name: string): name is ClaudeCommandName {
  return CLAUDE_COMMAND_CATALOG.some((spec) => spec.name === name)
}

/** The run of a name the engine serves through host_command: a catalog command or the mod's own request. */
function commandRunOf(name: string): CommandRun | undefined {
  if (isClaudeCommandName(name)) {
    return COMMAND_RUNS[name]
  }
  if (name === MOD_REQUEST_COMMAND_NAME) {
    return runModRequest
  }
  return undefined
}

/**
 * Runs one command by name for the host_command bridge tool. An unknown name is a refusal, and a
 * thrown failure becomes a command-failed refusal naming the command, so nothing escapes as a throw.
 * Reply and refusal text may echo the person's argument text or untrusted state, so their control
 * characters are made printable; a reply keeps its own line breaks.
 */
async function runHostCommand(
  context: CommandContext,
  name: string,
  args: string,
): Promise<HostCommandResult> {
  const run = commandRunOf(name)
  if (run === undefined) {
    if (!isCommandName(name)) {
      return bridgeRefusal("unknown-command", `${PRODUCT_NAME} command name is malformed`)
    }
    return bridgeRefusal("unknown-command", `no ${PRODUCT_NAME} command named ${name}`)
  }
  journalEvent("command.call", { name, args })
  try {
    const text = await run(args, context)
    return { ok: true, text: excerpt(printableLines(text), MAX_COMMAND_TEXT_CHARS) }
  } catch (error) {
    journalFailure(`command ${name}`, error)
    if (error instanceof CommandRefusal) {
      return bridgeRefusal(
        error.reason,
        excerpt(printableLines(error.message), MAX_COMMAND_TEXT_CHARS),
      )
    }
    // The reply names only a plain cause; the raw message (for a Git failure, Git's stderr) is kept in
    // the diagnostics log so a failure a person cannot see the cause of can still be traced.
    appendDiagnostic(`${commandLabel(name)} did not run: ${errorMessage(error)}`)
    return bridgeRefusal(
      "command-failed",
      printableExcerpt(
        `${commandLabel(name)} did not run: ${commandFailureCause(error)}`,
        MAX_COMMAND_TEXT_CHARS,
      ),
    )
  }
}

/**
 * A failed command's cause for a person: a config edit's validation message is authored text, a refusal
 * gives its own reason, and any other failure is named in plain words followed by its own message and
 * the journal that holds the rest.
 */
function commandFailureCause(error: unknown): string {
  if (error instanceof ConfigEditError) {
    return error.message
  }
  const cause = reportedFailure(error)
  if (isRefusal(errorMessage(error))) {
    return cause
  }
  // A failure the person cannot act on shows its own message and where the full record is.
  return `${cause}${journalPointer()}`
}

export { NOTHING_LIVE_TEXT, runHostCommand }
