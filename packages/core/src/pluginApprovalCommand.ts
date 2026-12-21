/** The plan approval command, which lands a reviewed plan as host-owned background work. */
import {
  APPROVAL_LABEL_SEPARATOR,
  type ApprovalControl,
  startApprovalControl,
} from "./approvalControl.ts"
import {
  APPROVAL_OPERATION,
  APPROVAL_START_MANY_TEXT,
  APPROVAL_STOP_TEXT,
  APPROVE_COMMAND_TEXT,
  approvalArguments,
  LEGACY_APPROVAL_PREFIX,
  reportBeforeStart,
} from "./approvalWording.ts"
import { approvePlan, preselectLegacyDraft } from "./author.ts"
import { errorMessage } from "./errorMessage.ts"
import { SESSION_ID_FIELD } from "./externalKeys.ts"
import { ignoreRejection } from "./noop.ts"
import { startOperation } from "./operation.ts"
import { approveCommandPrefixPattern, commandArgument } from "./patterns.ts"
import { approvePlanningBatches, selectApprovalBatches } from "./planningApproval.ts"
import { listPlanningRecords } from "./planningRecords.ts"
import type { ImplementDependencies, MakinaCommand } from "./pluginContract.ts"
import { startPlanRun } from "./pluginImplementStart.ts"
import { notifier } from "./sessionActivity.ts"
import { type CommandRequest, sessionCheckoutRoot } from "./sessions.ts"

/** Host capabilities an approval binds to its background run, and to the run it starts for `--start`. */
type ApprovalDependencies = ImplementDependencies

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
 * approval is registered with the kill switch; the approval continues under
 * the plugin lifetime and that control, and the verified report is delivered
 * to the invoking conversation when it settles. Registration precedes the
 * "started" notice, so a `/makina-stop` prompted by that notice always finds
 * the approval. A selection or registration refusal is reported directly,
 * without a "started" notice, and the started notice always precedes the outcome.
 * With `--start` after the target, an approval that landed exactly one plan then starts its run as a
 * typed `/makina-implement` does, after attempting the outcome notice, which ends at the landing and does
 * not say that nothing was started; one that landed several says how to start them, and one that
 * failed, was stopped or halted starts nothing.
 */
async function approvalCommand(
  dependencies: ApprovalDependencies,
  input: CommandRequest,
): Promise<void> {
  const { api, log, lifetime } = dependencies
  const { target: arg, start } = approvalArguments(
    commandArgument(input.prompt.text, approveCommandPrefixPattern),
  )
  const notify = notifier(api, input.sessionID)
  let selected: Selection | undefined
  let control: ApprovalControl
  let root = ""
  const landed: Landed = { slugs: [], halted: false }
  try {
    lifetime.signal.throwIfAborted()
    root = await sessionCheckoutRoot(api, input.sessionID)
    selected = await selectApproval({ log, root, arg, landed })
    control = await startApprovalControl(root, lifetime.signal, selected.label, {
      onCleanupFailure: (step, error) =>
        log(`plan approval cleanup failed (${step}): ${errorMessage(error)}`),
    })
  } catch (error) {
    // Only a refusal of work already selected is one the view can place.
    if (selected !== undefined) {
      await Promise.all(
        selected.subjects.map((subject) => keepRefusal(dependencies.log, root, subject, error)),
      )
    }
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
      `Makina plan approval started${choice3}; ${APPROVAL_STOP_TEXT}, and the report will arrive in this conversation when it settles.`,
    )
    .catch((error: unknown) => log(`plan approval notice failed: ${errorMessage(error)}`))
  ignoreRejection(
    lifetime.hold(
      settleApproval(dependencies, {
        approve: selected.approve,
        [SESSION_ID_FIELD]: input.sessionID,
        started,
        control,
        root,
        start,
        landed,
      })
        .finally(control.dispose)
        .catch((error: unknown) =>
          log(`plan approval report delivery failed: ${errorMessage(error)}`),
        ),
    ),
  )
  await started
}

/** One thing an approval was asked to land, as its refusal is kept: a planning batch or a legacy draft. */
interface ApprovalSubject {
  /** The argument that approves it again. */
  readonly target: string
  readonly title: string
  readonly plans: readonly string[]
  readonly branch?: string
}

/** What an approval approves: how, the label its control carries and the subjects it names. */
interface Selection {
  readonly approve: ApprovalRequest["approve"]
  readonly label: string
  readonly subjects: readonly ApprovalSubject[]
}

/**
 * Keep why `subject` did not land on the view, until it is approved or saved again. A stop by a
 * person keeps nothing, and a failure to keep it is logged: the conversation has the cause either way.
 */
async function keepRefusal(
  log: ApprovalDependencies["log"],
  root: string,
  subject: ApprovalSubject,
  error: unknown,
): Promise<void> {
  const { target, title, plans, branch } = subject
  try {
    const operation = await startOperation(root, {
      name: APPROVAL_OPERATION,
      running: "Approving",
      title,
      note: `Approving ${title}.`,
      stoppable: false,
      plans,
      ...(branch !== undefined && { branch }),
    })
    await operation.settle({
      state: "failed",
      summary: "Nothing landed. Fix the cause, then approve it again.",
      cause: errorMessage(error),
      retry: { kind: "approve", label: "approve again", target },
    })
  } catch (failure) {
    log(`the refusal of the approval of ${title} was not kept: ${errorMessage(failure)}`)
  }
}

/**
 * Read-only pre-selection of what `arg` approves: the staged legacy draft behind the legacy prefix,
 * else the planning batches it names. The approval re-selects these batches by branch under its
 * control, and records each plan it publishes in `landed`.
 */
async function selectApproval(selection: {
  log: ApprovalDependencies["log"]
  root: string
  arg: string
  landed: Landed
}): Promise<Selection> {
  const { log, root, arg, landed } = selection
  const published = (slugs: readonly string[]): void => {
    landed.slugs.push(...slugs)
  }
  if (arg.startsWith(LEGACY_APPROVAL_PREFIX)) {
    // The draft's own name labels the approval, so the view knows which draft is being approved.
    const draft = await preselectLegacyDraft(root, arg.slice(LEGACY_APPROVAL_PREFIX.length))
    const subject = { target: `${LEGACY_APPROVAL_PREFIX}${draft}`, title: draft, plans: [draft] }
    return {
      approve: async (signal, progress) => {
        try {
          return await approvePlan({ root, arg: draft, log, signal, progress, published })
        } catch (error) {
          if (!signal.aborted) {
            await keepRefusal(log, root, subject, error)
          }
          throw error
        }
      },
      label: draft,
      subjects: [subject],
    }
  }
  const batches = selectApprovalBatches(await listPlanningRecords(root), arg)
  const subjectOf = ({ branch, plans }: (typeof batches)[number]): ApprovalSubject => ({
    target: branch,
    title: branch,
    branch,
    plans: plans.map((plan) => plan.slug),
  })
  return {
    approve: (signal, progress) =>
      approvePlanningBatches(root, batches, {
        log,
        progress,
        signal,
        published,
        halted: () => {
          landed.halted = true
        },
        refused: (record, error) => keepRefusal(log, root, subjectOf(record), error),
      }),
    label: batches.map((record) => record.branch).join(APPROVAL_LABEL_SEPARATOR),
    subjects: batches.map(subjectOf),
  }
}

/** One admitted approval: its selected target, report destination and kill-switch control. */
interface ApprovalRequest {
  /** Publishes the target {@link approvalCommand} pre-selected, under the control's signal, reporting milestones through `progress`. */
  approve: (signal: AbortSignal, progress: (message: string) => void) => Promise<string>
  [SESSION_ID_FIELD]: string
  /** The "started" notice; milestones and the outcome are delivered only after it settles, so they never precede it. */
  started: Promise<void>
  /** Registered before the started notice and held through the optional run's admission. */
  control: ApprovalControl
  root: string
  /** Whether the approval asked for the run of the one plan it published to start. */
  start: boolean
  /** What the approval published, filled in as it lands. */
  landed: Landed
}

/** The plans an approval published, and whether a later batch's refusal or stop ended it early. */
interface Landed {
  readonly slugs: string[]
  halted: boolean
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
  const { approve, sessionID, started, control, root, start, landed } = request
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
    report = await approve(control.signal, progress)
  } catch (error) {
    await shown
    await reportApprovalFailure(dependencies, sessionID, error)
    return
  }
  const several = start && landed.slugs.length > 1
  const [only] = landed.slugs
  const starts = start && only !== undefined && landed.slugs.length === 1 && !landed.halted
  if (!starts) {
    await control.dispose()
  }
  log(`plan approval finished: ${report.split("\n")[0]}`)
  await shown
  let outcome = report
  if (several) {
    outcome = `${report}\n${APPROVAL_START_MANY_TEXT}`
  } else if (starts) {
    outcome = reportBeforeStart(report)
  }
  await notifier(api, sessionID)
    .outcome(outcome)
    .catch((error: unknown) => log(`plan approval report delivery failed: ${errorMessage(error)}`))
  if (starts) {
    if (await control.checkStop()) {
      await notifier(api, sessionID).outcome(
        `Implementation of ${only} did not start: ${errorMessage(control.signal.reason)}. The approval stands.`,
      )
      return
    }
    await startPlanRun(dependencies, { sessionId: sessionID, root, plan: only, control })
  }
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
