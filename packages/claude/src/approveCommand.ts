/**
 * /makina-approve on Claude Code. The engine selects the batches read-only first, so a target that
 * selects no batch is refused before anything is admitted; a bare target selects every pending batch.
 * Without --yes the run only names the batches it would land; with --yes it runs the core's own
 * approval command for this session, so the kill switch registration and the report are
 * the ones OpenCode runs: the command returns once the approval is admitted, and the report arrives
 * in this conversation when it settles.
 */

import { basename } from "node:path"
import { APPROVAL_LANDING, LEGACY_APPROVAL_PREFIX } from "@makina/core/approvalWording.ts"
import { preselectLegacyDraft } from "@makina/core/author.ts"
import { APPROVE_COMMAND_NAME, CONFIRM_FLAG, STOP_COMMAND_NAME } from "@makina/core/commandText.ts"
import { checkoutRoot } from "@makina/core/dashboard.ts"
import { asRefusal } from "@makina/core/errorMessage.ts"
import { printableText } from "@makina/core/excerpt.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { selectApprovalBatches } from "@makina/core/planningApproval.ts"
import { listPlanningRecords } from "@makina/core/planningRecords.ts"
import { parseConfirmation } from "./commandCatalog.ts"
import type { CommandContext } from "./commandSupport.ts"

/** The refusal of an approval the engine cannot report: no main session id to deliver the report to. */
const NO_REPORT_SESSION_TEXT =
  "no Claude Code session id for this session, so an approval report could not reach it"

/** The refusal of an approval the core did not register on this engine. */
const NO_APPROVAL_COMMAND_TEXT = "the plan approval is not available in this engine"

/**
 * What the approval of `target` would land, read-only: the planning branches it selects, in the order
 * they land, or the legacy draft behind the explicit legacy prefix. A target that selects no batch
 * throws its refusal, so nothing is admitted.
 */
async function approvalLabel(root: string, target: string): Promise<string> {
  if (target.startsWith(LEGACY_APPROVAL_PREFIX)) {
    const draft = await preselectLegacyDraft(root, target.slice(LEGACY_APPROVAL_PREFIX.length))
    return `legacy draft ${basename(draft)}`
  }
  const batches = selectApprovalBatches(await listPlanningRecords(root), target)
  return batches.map((record) => record.branch).join(", ")
}

/** The core command line of an approval of `target`, as OpenCode passes the typed command to it. */
function approvalPrompt(target: string): string {
  return `/${APPROVE_COMMAND_NAME} ${target}`.trimEnd()
}

/**
 * Names the batch an approval would land, or with --yes admits that approval through the core's own
 * command. The person's target is passed on exactly, so the core re-selects it under its own control.
 */
async function runApprove(args: string, context: CommandContext): Promise<string> {
  const { confirmed, rest } = parseConfirmation(args)
  const root = await checkoutRoot(context.projectDir)
  const label = printableText(await approvalLabel(root, rest))
  if (!confirmed) {
    return `Approving ${label} would squash-merge ${APPROVAL_LANDING}. Run ${approvalPrompt(rest)} ${CONFIRM_FLAG} to approve it.`
  }
  if (context.sessionId === undefined) {
    throw new Error(asRefusal(NO_REPORT_SESSION_TEXT))
  }
  const command = context.commands?.find(APPROVE_COMMAND_NAME)
  if (command === undefined) {
    throw new Error(asRefusal(NO_APPROVAL_COMMAND_TEXT))
  }
  await command.execute({
    [SESSION_ID_FIELD]: context.sessionId,
    prompt: { text: approvalPrompt(rest) },
  })
  return `Approval of ${label} submitted: /${STOP_COMMAND_NAME} cancels it before anything lands, and the report arrives in this conversation when it settles.`
}

export { NO_APPROVAL_COMMAND_TEXT, NO_REPORT_SESSION_TEXT, runApprove }
