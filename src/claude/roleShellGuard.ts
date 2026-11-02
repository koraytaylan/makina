/**
 * The guard that runs after a Claude role's shell command when no sandbox is available. The role hook
 * records the repository's main working tree before the command and rewrites the command to run this
 * program after it: a changed tree is refused with the confinement message, and restored when it was
 * clean before the command. A tree already dirty beforehand is never touched.
 */

import process from "node:process"
import {
  type CheckoutState,
  checkoutState,
  restoreCheckout,
  sameCheckout,
} from "../checkoutSnapshot.ts"
import { asRefusal, errorMessage, refusalReason } from "../errorMessage.ts"
import { parseJsonText } from "../jsonSpans.ts"
import { isPlainRecord } from "../record.ts"
import { type Confinement, confinementRefusal } from "../roleConfinement.ts"
import { parseConfinement } from "./roleRules.ts"

/** What the hook hands the guard: the role's confinement and the main working tree's state before the command. */
interface GuardPayload {
  readonly confinement: Confinement
  readonly before: CheckoutState
}

/** Parses the payload the hook wrote into the rewritten command, refusing anything not of that shape. */
function parseGuardPayload(text: string): GuardPayload {
  const value = parseJsonText(text)
  if (!(isPlainRecord(value) && isPlainRecord(value.before))) {
    throw new Error(asRefusal("role shell guard payload is malformed"))
  }
  const { head, branch, clean, snapshot } = value.before
  if (
    !(
      typeof head === "string" &&
      typeof branch === "string" &&
      typeof clean === "boolean" &&
      typeof snapshot === "string"
    )
  ) {
    throw new Error(asRefusal("role shell guard payload holds no main working tree state"))
  }
  const confinement = parseConfinement(value.confinement)
  if (confinement === null) {
    throw new Error(asRefusal("role shell guard payload holds no confinement"))
  }
  return { confinement, before: { head, branch, clean, snapshot } }
}

/** The sentence that tells the role the main working tree was left as the command moved it. */
const HEAD_MOVED_OUTCOME =
  "HEAD moved during the command, and a commit the host may have landed cannot be reverted, so the main working tree was left as the command left it."

/**
 * The refusal for a main working tree the command changed, or undefined when it is as it was before.
 * A changed tree that was clean before is restored; one dirty beforehand is left as the command left it.
 * A HEAD that moved is never exempt from the content check: the only tolerated move is a clean tree on
 * the same branch, clean before too, which is the commit the host landed. Any other move is refused and
 * left in place, since reverting HEAD could discard a commit the host landed.
 */
async function mainTreeRefusal(payload: GuardPayload): Promise<string | undefined> {
  const { confinement, before } = payload
  const { repository } = confinement
  const after = await checkoutState(repository)
  if (sameCheckout(before, after)) {
    return undefined
  }
  if (after.head !== before.head) {
    if (before.clean && after.clean && after.branch === before.branch) {
      return undefined
    }
    return `${confinementRefusal(repository, confinement)}\n${HEAD_MOVED_OUTCOME}`
  }
  const restored = await restoreCheckout(repository, before, { allowDetached: false })
  const outcome = restoreOutcome(restored, before.clean)
  return `${confinementRefusal(repository, confinement)}\n${outcome}`
}

/** The sentence that tells the role what became of the main working tree. */
function restoreOutcome(restored: boolean, cleanBefore: boolean): string {
  if (restored) {
    return "The main working tree was restored to its state before the command."
  }
  if (cleanBefore) {
    return "The main working tree could not be restored; restore it before continuing."
  }
  return "The main working tree was dirty before the command, so this change was left in place."
}

/** Runs the guard for the payload text and returns the process status: 0 when the tree is as it was. */
async function runGuard(text: string | undefined): Promise<number> {
  try {
    const refusal = await mainTreeRefusal(parseGuardPayload(text ?? ""))
    if (refusal === undefined) {
      return 0
    }
    process.stderr.write(`${refusal}\n`)
  } catch (error) {
    const reason = refusalReason(errorMessage(error))
    process.stderr.write(`${asRefusal(`role shell guard failed: ${reason}`)}\n`)
  }
  return 1
}

if (import.meta.main) {
  process.exitCode = await runGuard(process.argv[2])
}
