/**
 * The stop of an operation: the control each stoppable one registers, which of them a person's words
 * name, and the request that reaches it from any process.
 */
import { basename } from "node:path"
import { approvalTargets, liveApprovals, requestApprovalStop } from "./approvalControl.ts"
import { LEGACY_APPROVAL_PREFIX } from "./approvalWording.ts"
import { type ControlKind, requestControlStop, startControl } from "./backgroundControl.ts"
import { requestStop, type StopSource } from "./checkpointStop.ts"
import { journalFailure } from "./journal.ts"
import { type OperationCard, operationLive, readOperations } from "./operationRecords.ts"
import { resolvePlanDir } from "./resolvePlanDir.ts"
import { removeWorkCard } from "./workCards.ts"

/** The stop control of every operation a person can stop. */
const OPERATION_CONTROL: ControlKind = {
  directory: "operations",
  stopReason: "stopped by a person",
  finished: "the work has already ended",
}

/** A stop control of the operation `ref`, or none when it cannot be registered, which is journaled. */
async function operationControl(root: string, ref: string, label: string) {
  try {
    return await startControl(OPERATION_CONTROL, root, new AbortController().signal, {
      label,
      token: ref,
    })
  } catch (error) {
    journalFailure("operation stop control", error, { ref })
  }
}

/**
 * Whether `argument` names the operation: its ref, a plan it works on, its planning branch, or a
 * `planning:<branch>/<plan>` reference of it.
 */
function operationNamed(card: OperationCard, argument: string): boolean {
  const { ref, plans = [], branch } = card.operation
  // A plan is named by its slug or by the number it starts with.
  const namesPlan = (plan: string): boolean => plan === argument || plan.startsWith(`${argument}-`)
  if (argument === ref || argument === branch || plans.some(namesPlan)) {
    return true
  }
  const [, path] = argument.split("planning:")
  if (path === undefined || branch === undefined) {
    return false
  }
  const separator = path.lastIndexOf("/")
  return (
    branch.endsWith(`/${path.slice(0, separator)}`) && plans.includes(path.slice(separator + 1))
  )
}

/** The live, stoppable operations of the repository `root` belongs to. */
async function stoppableOperations(root: string): Promise<OperationCard[]> {
  return (await readOperations(root)).filter(
    (card) => operationLive(card) && card.operation.control !== undefined,
  )
}

/** Ask the stoppable operation `card` to stop. */
async function stopOperation(root: string, card: OperationCard): Promise<void> {
  await requestControlStop(OPERATION_CONTROL, root, card.operation.control as string)
}

/** Whether `argument` names what an approval under `label` approves: its branch or its legacy draft. */
function approvalNamed(label: string | undefined, argument: string): boolean {
  return approvalTargets(label).some(
    (target) => target === argument || target === `${LEGACY_APPROVAL_PREFIX}${argument}`,
  )
}

/** Stop every approval under way that `argument` names, answering the names of those asked to stop. */
async function stopNamedApprovals(root: string, argument: string): Promise<string[]> {
  const named = (await liveApprovals(root)).filter(({ label }) => approvalNamed(label, argument))
  await Promise.all(named.map(({ token }) => requestApprovalStop(root, token)))
  return named.map(({ label }) => `plan approval of ${label}`)
}

/**
 * Stop every live operation and approval `argument` names, answering the names of those asked to
 * stop, none when it names no live one.
 * @throws {Error} When a stop request of one cannot be written.
 */
async function stopNamedOperations(root: string, argument: string): Promise<string[]> {
  const named = (await stoppableOperations(root)).filter((card) => operationNamed(card, argument))
  await Promise.all(named.map((card) => stopOperation(root, card)))
  const operations = named.map(
    (card) => `${card.operation.name.toLowerCase()} ${card.operation.ref}`,
  )
  return [...operations, ...(await stopNamedApprovals(root, argument))]
}

/**
 * Remove the notice of the ended operation whose ref is `argument`, answering its name, or nothing
 * when no ended operation goes by it.
 */
async function dismissOperation(root: string, argument: string): Promise<string | undefined> {
  const card = (await readOperations(root)).find(
    (held) => held.operation.ref === argument && !operationLive(held),
  )
  if (card === undefined) {
    return undefined
  }
  await removeWorkCard(root, card.id)
  return card.operation.name
}

/**
 * Stop what `argument` names for a person: the live run of a plan, else the live operations that go
 * by that name (a repair of a planning batch, or one that holds no run). Answers what was asked to stop.
 * @throws {Error} The run's refusal when `argument` names neither.
 */
async function requestNamedStop(
  root: string,
  argument: string,
  source: StopSource,
): Promise<string> {
  let slug: string | undefined
  let refusal: unknown
  try {
    slug = basename(await resolvePlanDir(root, argument))
    await requestStop(root, slug, source)
    return slug
  } catch (error) {
    refusal = error
  }
  const stopped = await stopNamedOperations(root, slug ?? argument)
  if (stopped.length === 0) {
    throw refusal
  }
  return stopped.join(", ")
}

export {
  dismissOperation,
  OPERATION_CONTROL,
  operationControl,
  requestNamedStop,
  stopNamedOperations,
  stopOperation,
  stoppableOperations,
}
