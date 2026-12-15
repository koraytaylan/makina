/** One repair worker turn: a tracked architect session, its prompt and its single report format correction. */
import { PARENT_ID_KEY } from "./externalKeys.ts"
import {
  finishAfterTurn,
  settled,
  spawnTrackedSession,
  type TrackedSessionDeps,
} from "./factoryRoleSessions.ts"
import { promptAndExtract } from "./promptTurn.ts"
import { reportFormatIssue, sameArchitectEvidence, sameReviewEvidence } from "./repairReview.ts"
import { type RepairRole, repairPermissions, roleContract } from "./repairRoles.ts"
import { hostRepairSnapshot } from "./repairSnapshot.ts"
import { roleMilestone } from "./sessionActivity.ts"
import type { PromptOptions } from "./sessions.ts"
import { structuredReply } from "./structuredReply.ts"
import type { CardAgentSink } from "./taskStages.ts"
import type { Gate } from "./types.ts"

/** The prompt that resumes an architect whose turn ended with no report at all. */
const UNFINISHED_REPAIR_TURN =
  "Your turn ended without the required report, so this repair pass is not finished. Continue the repair in this session with your tools, then end your turn with the report."

/** A repair worker's role: the architect repairs, the reviewer independently reviews. */
type RepairWorkerRole = RepairRole

/**
 * What one worker turn needs from its driver. `deps` spawns, prompts and finishes the
 * worker; `children` holds it until its finish is confirmed; `history` and `report` are
 * the driver's accumulated evidence, read when the prompt is sent.
 */
interface RepairWorkerContext {
  readonly deps: TrackedSessionDeps
  readonly parentId: string
  readonly checkout: string
  readonly model: string
  readonly gates: Gate[]
  /** The toolchains the worker's shell keeps; absent keeps every home toolchain. */
  readonly toolchains?: readonly string[]
  readonly brief: string
  readonly turns: PromptOptions
  readonly history: readonly string[]
  readonly report: string | undefined
  readonly children: Set<string>
  /** Whether the repair targets an unapproved planning batch, whose contract differs. */
  readonly draft: boolean
  /** Reports the worker as an agent of the repair's card, with the pass it works on as its note. */
  readonly agent?: { readonly sink: CardAgentSink | undefined; readonly note: string }
}

/** Run one tracked worker turn and return its (possibly format-corrected) reply. */
async function runRepairWorker(
  context: RepairWorkerContext,
  role: RepairWorkerRole,
  signal: AbortSignal,
): Promise<string> {
  const { deps, parentId, brief, turns } = context
  const id = await spawnTrackedSession(
    deps,
    {
      [PARENT_ID_KEY]: parentId,
      title: `Architect${(role === "reviewer" && " review") || ""}: Makina repair`,
      directory: context.checkout,
      model: context.model,
      permissions: repairPermissions(role),
      verification: context.gates,
      unrestrictedVerification: true,
      toolchains: context.toolchains,
      // The signal the worker's turn is bound to, so a stop ends the spawn before the host creates a session.
      signal,
    },
    { role, note: context.agent?.note, sink: context.agent?.sink },
  )
  context.children.add(id)
  // The async closure turns a synchronous abort into the turn's captured error.
  const outcome = await settled(
    (async () => {
      signal.throwIfAborted()
      const reply = await promptAndExtract(
        deps.api,
        id,
        `${brief}\n\n# Accumulated failure history\n${context.history.join("\n\n") || "None."}\n\n# Latest worker report\n${context.report ?? "None."}\n\n${roleContract(role, context.draft)}`,
        { ...turns, signal },
      )
      return await correctRepairReport(context, { id, role }, reply, signal)
    })(),
  )
  // A failed finish leaves the id in `children`, so the driver fails closed naming both causes.
  await finishAfterTurn(deps, parentId, id, outcome)
  context.children.delete(id)
  if ("error" in outcome) {
    throw outcome.error
  }
  return outcome.value
}

async function correctRepairReport(
  context: RepairWorkerContext,
  { id, role }: { id: string; role: RepairWorkerRole },
  reply: string,
  signal: AbortSignal,
): Promise<string> {
  let report = reply
  if (role === "architect" && structuredReply(reply) === null) {
    // A turn that ended mid-work states no report to reformat, so the repair continues first.
    report = await promptAndExtract(
      context.deps.api,
      id,
      `${UNFINISHED_REPAIR_TURN}\n\n${roleContract(role, context.draft)}`,
      { ...context.turns, signal, attachments: undefined },
    )
  }
  if (structuredReply(report) === null) {
    return report
  }
  const issue = reportFormatIssue(role, report)
  if (!issue) {
    return report
  }
  await roleMilestone(
    context.deps.api,
    context.parentId,
    "Repair: checking the checkouts before a format correction.",
    { stage: "snapshot" },
  )
  const before = await hostRepairSnapshot(context.checkout)
  const corrected = await promptAndExtract(
    context.deps.api,
    id,
    `Format correction only, not another repair or review: ${issue}\nUse only evidence already collected in this session; do not inspect files, call tools, run proofs, edit, recover, or repeat the audit. Return the same decision and evidence in the required schema; never turn a failed proof into an expected failure. A status must be exactly COMPLETE or FAILED: write any other status, such as blocked or partial, as FAILED. Preserve all existing fields and never add a decision field (status, verdict, blocker) the original lacked. Every attempted entry must be a string; if you embedded a structured proof record there, serialize that object losslessly as a JSON string rather than dropping it. For a missing expectedExitCode field, add it only if that check's own reviewer note already explicitly declares expectedExitCode; command output never declares an expectation. If evidence is missing, report that blocker, never fabricate it.\n\n${roleContract(role, context.draft)}`,
    { ...context.turns, signal, attachments: undefined },
  )
  // A changed repository is the role's fault; only a failed snapshot is the host's.
  await roleMilestone(
    context.deps.api,
    context.parentId,
    "Repair: checking the checkouts after a format correction.",
    { stage: "snapshot" },
  )
  if ((await hostRepairSnapshot(context.checkout)) !== before) {
    throw new Error("Report format correction changed the repository")
  }
  if (role === "reviewer" && !sameReviewEvidence(report, corrected)) {
    return report
  }
  if (role === "architect" && !sameArchitectEvidence(report, corrected)) {
    return report
  }
  return corrected
}

export type { RepairWorkerRole }
export { runRepairWorker }
