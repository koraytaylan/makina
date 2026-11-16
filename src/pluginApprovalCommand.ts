/** The plan approval command, which proves and lands a reviewed plan as host-owned background work. */
import { type ApprovalControl, startApprovalControl } from "./approvalControl.ts"
import { APPROVE_COMMAND_TEXT, LEGACY_APPROVAL_PREFIX } from "./approvalWording.ts"
import { approvePlan, preselectLegacyDraft } from "./author.ts"
import { STOP_COMMAND_NAME } from "./commandText.ts"
import { errorMessage } from "./errorMessage.ts"
import { SESSION_ID_FIELD } from "./externalKeys.ts"
import { ignoreRejection } from "./noop.ts"
import { approveCommandPrefixPattern, commandArgument } from "./patterns.ts"
import { approvePlanningBatches, selectApprovalBatches } from "./planningApproval.ts"
import { listPlanningRecords } from "./planningRecords.ts"
import type { MakinaCommand, PluginWorkflows } from "./pluginContract.ts"
import { notifier } from "./sessionActivity.ts"
import { type CommandRequest, sessionCheckoutRoot } from "./sessions.ts"

/** Host capabilities an approval binds to its background proof run. */
type ApprovalDependencies = Pick<PluginWorkflows, "api" | "log" | "lifetime">

function approvalCommandDefinition(dependencies: ApprovalDependencies): MakinaCommand {
  return {
    ...APPROVE_COMMAND_TEXT,
    execute: (input) => approvalCommand(dependencies, input),
  }
}

/**
 * Admit an explicitly selected approval as host-owned background work: the
 * command returns once the checkout is resolved, a planning branch or, behind
 * the explicit legacy prefix, a staged draft is selected read-only, and the
 * approval is registered with the kill switch; the proof run continues under
 * the plugin lifetime and that control, and the verified report is delivered
 * to the invoking conversation when it settles. Registration precedes the
 * "started" notice, so a `/makina-stop` prompted by that notice always finds
 * the approval. A selection or registration refusal is reported directly,
 * without a "started" notice, and the started notice always precedes the outcome.
 */
async function approvalCommand(
  dependencies: ApprovalDependencies,
  input: CommandRequest,
): Promise<void> {
  const { api, log, lifetime } = dependencies
  const arg = commandArgument(input.prompt.text, approveCommandPrefixPattern)
  const notify = notifier(api, input.sessionID)
  let approve: ApprovalRequest["approve"]
  let control: ApprovalControl
  try {
    lifetime.signal.throwIfAborted()
    const root = await sessionCheckoutRoot(api, input.sessionID)
    let label: string
    // Read-only pre-selection; the approval re-selects these batches by branch under its control.
    if (arg.startsWith(LEGACY_APPROVAL_PREFIX)) {
      const draft = arg.slice(LEGACY_APPROVAL_PREFIX.length)
      await preselectLegacyDraft(root, draft)
      approve = (signal) => approvePlan({ root, arg: draft, log, signal })
      label = draft
    } else {
      const batches = selectApprovalBatches(await listPlanningRecords(root), arg)
      approve = (signal, progress) =>
        approvePlanningBatches(root, batches, { log, progress, signal })
      label = batches.map((record) => record.branch).join(", ")
    }
    control = await startApprovalControl(root, lifetime.signal, label, {
      onCleanupFailure: (step, error) =>
        log(`plan approval cleanup failed (${step}): ${errorMessage(error)}`),
    })
  } catch (error) {
    await reportApprovalFailure(dependencies, input.sessionID, error)
    return
  }
  let choice3: string
  if (arg) {
    choice3 = ` for ${arg}`
  } else {
    choice3 = ""
  }
  const started = notify
    .progress(
      `Makina plan approval started in the background${choice3}; /${STOP_COMMAND_NAME} cancels its proofs before anything lands, and the report will arrive in this conversation when it settles.`,
    )
    .catch((error: unknown) => log(`plan approval notice failed: ${errorMessage(error)}`))
  ignoreRejection(
    lifetime.hold(
      settleApproval(dependencies, {
        approve,
        [SESSION_ID_FIELD]: input.sessionID,
        started,
        control,
      }).catch((error: unknown) =>
        log(`plan approval report delivery failed: ${errorMessage(error)}`),
      ),
    ),
  )
  await started
}

/** One admitted approval: its selected target, report destination and kill-switch control. */
interface ApprovalRequest {
  /** Publishes the target {@link approvalCommand} pre-selected, under the control's signal, reporting milestones through `progress`. */
  approve: (signal: AbortSignal, progress: (message: string) => void) => Promise<string>
  [SESSION_ID_FIELD]: string
  /** The "started" notice; milestones and the outcome are delivered only after it settles, so they never precede it. */
  started: Promise<void>
  /** Registered before the started notice; {@link settleApproval} owns and disposes it. */
  control: ApprovalControl
}

/**
 * Run one approval under its registered kill-switch control. Each milestone is shown as a notice in
 * the invoking conversation, in order after the started notice and before the outcome notice.
 */
async function settleApproval(
  dependencies: ApprovalDependencies,
  request: ApprovalRequest,
): Promise<void> {
  const { api, log } = dependencies
  const { approve, sessionID, started, control } = request
  let shown: Promise<void> = started
  const progress = (message: string): void => {
    shown = shown
      .then(() => notifier(api, sessionID).progress(message))
      .catch((error: unknown) =>
        log(`plan approval progress notice failed: ${errorMessage(error)}`),
      )
  }
  let report: string
  try {
    try {
      report = await approve(control.signal, progress)
    } finally {
      await control.dispose()
    }
  } catch (error) {
    await shown
    await reportApprovalFailure(dependencies, sessionID, error)
    return
  }
  log(`plan approval finished: ${report.split("\n")[0]}`)
  await shown
  await notifier(api, sessionID).outcome(report)
}

async function reportApprovalFailure(
  dependencies: Pick<ApprovalDependencies, "api" | "log">,
  sessionId: string,
  error: unknown,
): Promise<void> {
  const { api, log } = dependencies
  log(`plan approval failed: ${errorMessage(error)}`)
  await notifier(api, sessionId).outcome(`Makina plan approval failed: ${errorMessage(error)}`)
}

export { approvalCommandDefinition }
