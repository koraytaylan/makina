/**
 * The cards of operations as they are read back: which are live, which are the same work as another,
 * and the removal of the outcomes a later start of the work supersedes.
 */
import { compareCodeUnits } from "./compare.ts"
import { type OperationDetail, operationEnded } from "./operationShape.ts"
import type { WorkCard } from "./workCardShape.ts"
import { readWorkCards, removeWorkCard, type StoredWorkCard } from "./workCards.ts"

/** Most ended operations whose cards a repository keeps. */
const MAX_KEPT_OUTCOMES = 16

/** A card of an operation, as it is read back. */
type OperationCard = StoredWorkCard & { readonly operation: OperationDetail }

function isOperationCard(card: StoredWorkCard): card is OperationCard {
  return card.operation !== undefined
}

/** Whether the operation is under way: not ended, and its process still runs. */
function operationLive(card: OperationCard): boolean {
  return !(card.stale || operationEnded(card.operation.state))
}

/**
 * Whether a new operation `b` is the same work as the earlier `a`: the same request, or a shared plan
 * or planning batch. Earlier work that never got as far as naming either is superseded by the next
 * of its name.
 */
function sameWork(a: OperationDetail, b: OperationDetail): boolean {
  if (a.name !== b.name) {
    return false
  }
  if (a.plans === undefined && a.branch === undefined) {
    return true
  }
  if (a.request !== undefined && a.request === b.request) {
    return true
  }
  if (a.branch !== undefined && a.branch === b.branch) {
    return true
  }
  return (a.plans ?? []).some((plan) => (b.plans ?? []).includes(plan))
}

/** Every operation card of the repository `root` belongs to, oldest first. */
async function readOperations(root: string): Promise<OperationCard[]> {
  const { cards } = await readWorkCards(root)
  return cards.filter(isOperationCard)
}

/**
 * Remove the cards of other work whose process died: they show nowhere, and a read stops at its first
 * files, so kept they would crowd a live card out.
 */
async function removeDeadCards(root: string): Promise<void> {
  const { cards, issues } = await readWorkCards(root)
  const dead = cards.filter((card) => !isOperationCard(card) && card.stale)
  await Promise.all(dead.map((card) => removeWorkCard(root, card.id)))
  // A removal makes room for a file the read did not reach.
  if (dead.length > 0 && issues.length > 0) {
    await removeDeadCards(root)
  }
}

/**
 * Remove the cards of earlier operations this one supersedes, and the oldest outcomes past the most
 * a repository keeps. A live operation is never removed.
 */
async function supersede(root: string, current: WorkCard): Promise<void> {
  const detail = current.operation as OperationDetail
  await removeDeadCards(root)
  const past = (await readOperations(root)).filter(
    (card) => card.id !== current.id && !operationLive(card),
  )
  const superseded = past.filter((card) => sameWork(card.operation, detail))
  const kept = past
    .filter((card) => !superseded.includes(card))
    .toSorted((a, b) => b.updatedAt - a.updatedAt || compareCodeUnits(a.id, b.id))
  await Promise.all(
    [...superseded, ...kept.slice(MAX_KEPT_OUTCOMES)].map((card) => removeWorkCard(root, card.id)),
  )
}

export type { OperationCard }
export { isOperationCard, MAX_KEPT_OUTCOMES, operationLive, readOperations, supersede }
