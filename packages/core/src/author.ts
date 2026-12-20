import { rm } from "node:fs/promises"
import { join } from "node:path"
import { LEGACY_APPROVAL_NOTE } from "./approvalWording.ts"
import {
  type PublicationProof,
  publicationName,
  selectDraft,
  verifyDraftPublication,
} from "./authorDraftCopy.ts"
import { publishDraft } from "./authorPublish.ts"
import { APPROVE_COMMAND_NAME, IMPLEMENT_COMMAND_NAME, PLAN_COMMAND_NAME } from "./commandText.ts"
import { assertDraftsOutsideRepository, draftsDir, listDrafts } from "./drafts.ts"
import { errorMessage } from "./errorMessage.ts"
import { INVOKING_SESSION_ID_KEY, SESSION_ID_FIELD } from "./externalKeys.ts"
import { shortOid } from "./git.ts"
import { tryRepositoryRoot } from "./gitRepository.ts"
import { validatePlan } from "./plan.ts"
import { planningAttachments, planningCoordinator } from "./planningPrompts.ts"
import { planRecordDir } from "./planPaths.ts"
import { admitSessionPrompt } from "./sessionActivity.ts"
import type { PromptAttachments, SessionApi } from "./sessions.ts"
import type { ToolCalling } from "./types.ts"

/** Host capabilities and objective for the main-chat planning handoff. */
interface AuthorDeps {
  api: SessionApi
  root: string
  [INVOKING_SESSION_ID_KEY]: string
  objective: string
  /** Delivery for the authoring handoff prompt — the command's own delivery. */
  delivery?: "steer" | "queue"
  attachments?: PromptAttachments
  /** How the model calls plugin tools in the handoff prompt. */
  toolCalling: ToolCalling
}

/**
 * Admit the planning role into the invoking chat, preserving its request and
 * attachments; no child, branch or model work is started by the command itself.
 */
async function startPlanAuthor(deps: AuthorDeps): Promise<void> {
  const { root, invokingSessionID, objective } = deps
  const { api } = deps
  if ((await tryRepositoryRoot(root)) === undefined) {
    throw new Error(
      `refused: ${root} is not a git repository — /${PLAN_COMMAND_NAME} authors plans that /${APPROVE_COMMAND_NAME} publishes and /${IMPLEMENT_COMMAND_NAME} lands inside git; run it inside a git repository`,
    )
  }
  await admitSessionPrompt(api, {
    ...planningAttachments(deps.attachments),
    [SESSION_ID_FIELD]: invokingSessionID,
    text: planningCoordinator(objective, deps.toolCalling),
    delivery: deps.delivery ?? "steer",
  })
}

/** Repository and draft selection for the explicit publish-and-commit approval step. */
interface ApproveDeps {
  root: string
  /** Draft number, name, or path; empty → the only staged draft. */
  arg: string
  log: (message: string) => void
  /** Cancels the publication proof; nothing is published once it aborts. */
  signal?: AbortSignal
  /** Told each proof step as it starts, so the approval shows what it is proving. */
  progress?: (message: string) => void
  /** Told the slug the draft was published as, once it is committed. */
  published?: (slugs: readonly string[]) => void
}

/**
 * Read-only selection of the staged legacy draft `arg` names (empty selects the
 * only staged draft), so a command can refuse a bad selection before admitting
 * any background work. It never writes: staging is named, not created.
 * @returns The selected draft's directory name inside the staging area.
 * @throws {Error} With the refusal text when nothing is staged, several drafts
 * are staged and `arg` is empty, several drafts share the number `arg` names, or
 * no staged draft matches `arg`.
 */
async function preselectLegacyDraft(root: string, arg: string): Promise<string> {
  return selectDraft(await listDrafts(root), arg, draftsDir(root))
}

/**
 * Legacy draft publication for `/makina-approve legacy/<N>`: validate a
 * staged external draft fail-closed, copy it into docs/plans/ (renumbering when
 * its number was taken since drafting), and commit only the plan directory.
 * Any failure after the copy starts removes the partially published directory.
 * Returns the human-readable report of a successful approval.
 * @throws {Error} With the refusal text, unchanged, when nothing is staged, the
 * selection matches no single draft, the draft or its copy breaks the authoring
 * contract, its number was taken while proofs ran, or HEAD or the staged draft moved
 * away from what the proofs ran on; nothing is committed then. A commit that does not
 * carry exactly the validated plan is undone when it sits directly on the baseline, and
 * reported otherwise.
 */
async function approvePlan(deps: ApproveDeps): Promise<string> {
  const { root, arg, log, signal, progress, published } = deps
  signal?.throwIfAborted()
  if ((await tryRepositoryRoot(root)) === undefined) {
    throw new Error(
      `refused: ${root} is not a git repository — /${APPROVE_COMMAND_NAME} publishes drafts into docs/plans/ and commits them; run it inside a git repository`,
    )
  }
  // Selection only reads; a listed draft proves staging exists before its location is checked.
  const name = await preselectLegacyDraft(root, arg)
  const staging = await assertDraftsOutsideRepository(root)

  const draftPath = join(staging, name)
  const { plan, issues } = await validatePlan(draftPath)
  // Authoring validation already refuses gated tasks, so a validated plan has none.
  if (!plan) {
    throw new Error(
      `refused: draft ${name} does not satisfy the authoring contract — nothing was written to the repository:\n${issues.map((issue) => `- ${issue}`).join("\n")}`,
    )
  }

  const publishAs = await publicationName(root, name, log)
  const rel = planRecordDir(publishAs)
  const publication = { root, name, draftPath, publishAs, rel, dest: join(root, rel) }
  // Any declared proof is run: preflight feasibility or fresh-checkout execution witnesses.
  let proof: PublicationProof | undefined
  if (plan.preflightChecks || plan.executionChecks) {
    proof = await verifyDraftPublication(publication, log, signal, progress)
  } else {
    proof = undefined
  }
  signal?.throwIfAborted()
  const oid = await publishDraft(publication, proof)
  published?.([publishAs])
  const leftover = await removeApprovedDraft(draftPath, log)
  log(`approved: ${name} published as ${rel} (${shortOid(oid)})`)

  const renumbered: string[] = []
  if (publishAs !== name) {
    renumbered.push(
      `(renumbered from draft ${name} — the number was taken by a published plan or a planning batch)`,
    )
  }
  const leftoverLines: string[] = []
  if (leftover) {
    leftoverLines.push("", leftover)
  }
  return [
    `approved: plan ${publishAs} published at ${rel} and committed as ${shortOid(oid)}`,
    ...renumbered,
    "",
    ...plan.tasks.map((task) => `- ${task.id}: ${task.title}`),
    "",
    LEGACY_APPROVAL_NOTE,
    ...leftoverLines,
  ].join("\n")
}

/**
 * Remove the staged draft of a plan that is already committed. The commit stands either
 * way, so a removal failure is logged and returned as a note for the success report
 * instead of being thrown: a reported failure would invite a retry that publishes the
 * still-staged draft again under a new number.
 */
async function removeApprovedDraft(
  draftPath: string,
  log: (message: string) => void,
): Promise<string | undefined> {
  try {
    await rm(draftPath, { recursive: true, force: true })
    return undefined
  } catch (error) {
    log(`approved draft removal failed: ${draftPath}: ${errorMessage(error)}`)
    return `warning: the staged draft ${draftPath} could not be removed (${errorMessage(error)}); delete it by hand so it is not approved again`
  }
}

export { approvePlan, preselectLegacyDraft, startPlanAuthor }
