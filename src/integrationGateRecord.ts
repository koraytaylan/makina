import {
  type CheckoutState,
  checkoutSnapshot,
  forceRestore,
  restoreCheckout,
} from "./checkoutSnapshot.ts"
import type { IntegrationRound } from "./factoryTypes.ts"
import type { GateResult } from "./gateResult.ts"
import { shortOid } from "./git.ts"
import { checkoutAt, currentBranch, revParse } from "./gitRepository.ts"
import { changedPathListing, statusClean } from "./gitStatus.ts"
import { sha256Hex } from "./sha256.ts"
import type { Gate } from "./types.ts"

/** Corrective guidance once the host has restored a checkout a gate sweep changed. */
const DISCARDED_BYPRODUCTS =
  "The host discarded these byproducts; make the gate write only ignored output (or stop it modifying the checkout) without weakening the gate."

/**
 * Gates may write only ignored output. When a sweep changed project files or
 * Git state, a formerly clean checkout is restored exactly, so the byproducts
 * can never be blamed on a reviewer or committed by a fix pass, and the
 * mutation becomes a failed gate result whose fingerprint (the changed paths)
 * makes a repeat after a corrective pass terminal. A mutation the host cannot
 * separate from pre-existing edits, or cannot undo, blocks immediately.
 */
async function gateCheckoutMutation(
  worktree: string,
  before: CheckoutState,
  gates: Gate[],
  results: GateResult[],
): Promise<GateMutation | undefined> {
  const head = await revParse(worktree, "HEAD")
  if (head === before.head && (await checkoutSnapshot(worktree)) === before.snapshot) {
    return
  }
  let moved: string
  if (head === before.head) {
    moved = ""
  } else {
    moved = `; HEAD moved ${shortOid(before.head)} -> ${shortOid(head)}`
  }
  return restoredGateMutation({
    worktree,
    gates,
    results,
    moved,
    restore: () => restoreCheckout(worktree, before, { allowDetached: false }),
  })
}

/** A restored sweep mutation as a failed gate result, or the blocker when it could not be undone. */
type GateMutation = { result: GateResult } | { blocked: string }

/**
 * Name the paths a sweep changed, then undo them with `restore`. The changed
 * paths are listed before the restore runs, so the failed result and its
 * fingerprint describe what the gates actually wrote.
 */
async function restoredGateMutation(input: {
  worktree: string
  gates: Gate[]
  results: GateResult[]
  moved: string
  restore: () => Promise<boolean>
}): Promise<GateMutation> {
  const { worktree, gates, results, moved, restore } = input
  const paths = await changedPathListing(worktree)
  const ran = gates
    .slice(0, results.length)
    .map((gate) => `'${gate.name}'`)
    .join(", ")
  const detail = `integration gate(s) ${ran} changed project files or Git state; gates may write only ignored output${moved}\nChanged paths:\n${paths.join("\n") || "(none listed; index or HEAD changed)"}`
  if (!(await restore())) {
    return {
      blocked: `${detail}\nThe host could not restore the pre-gate checkout, so gate byproducts cannot be separated from product edits; refusing review and fix passes.`,
    }
  }
  return {
    result: {
      passed: false,
      output: `${detail}\n${DISCARDED_BYPRODUCTS}`,
      fingerprint: sha256Hex(`${moved}\0${paths.join("\0")}`),
    },
  }
}

/**
 * Finish a sweep whose gates edited the protected plan record. The record kept
 * its dedicated repair route; every other path the gates changed is still
 * judged and restored, so byproducts never stay dirty into the next round
 * where they could be neither restored nor attributed. A restore failure
 * blocks; otherwise the round is the record repair, whose detail names the
 * restored byproducts. Their fingerprint never reaches the gate-failure
 * history, so repeats are bounded only by the stalled and ceiling round budget.
 */
async function repairedGateRecord(input: {
  integrationWorktree: string
  round: number
  before: CheckoutState
  /** HEAD after the gates and before the record repair. */
  gateHead: string
  gates: Gate[]
  gateResults: GateResult[]
}): Promise<IntegrationRound> {
  const { integrationWorktree, round, before, gateHead, gates, gateResults } = input
  const repaired = `round ${round}: repaired an unauthorized plan-record edit`
  const mutation = await gateByproductsAfterRepair(
    integrationWorktree,
    { ...before, gateHead },
    gates,
    gateResults,
  )
  if (!mutation) {
    return { kind: "fix", changed: false, detail: repaired }
  }
  if ("blocked" in mutation) {
    return { kind: "blocked", detail: mutation.blocked }
  }
  return {
    kind: "fix",
    changed: false,
    detail: `${repaired}; the host also restored the gates' other checkout changes:\n${mutation.result.output}`,
  }
}

/**
 * Judge gate byproducts after a plan-record repair. Gates that moved HEAD are
 * judged against the exact pre-gate checkout, which also discards the repair
 * commit stacked on their commit: the record was already intact before the
 * gates ran. A repair that alone committed on the pre-gate branch leaves a
 * clean checkout at that host commit as the expected state, since the
 * pre-gate snapshot names the earlier HEAD; any remaining change is then a
 * byproduct, restored to that commit and verified clean.
 */
async function gateByproductsAfterRepair(
  worktree: string,
  before: CheckoutState & { gateHead: string },
  gates: Gate[],
  results: GateResult[],
): Promise<GateMutation | undefined> {
  const head = await revParse(worktree, "HEAD")
  if (before.gateHead !== before.head || head === before.head) {
    return gateCheckoutMutation(worktree, before, gates, results)
  }
  const branch = await currentBranch(worktree)
  if (branch === before.branch && (await statusClean(worktree))) {
    return
  }
  return restoredGateMutation({
    worktree,
    gates,
    results,
    moved: "",
    restore: async () =>
      before.clean &&
      branch === before.branch &&
      Boolean(branch) &&
      (await restoreCleanCommit(worktree, branch, head)),
  })
}

/**
 * Return a checkout to a clean `branch` at `head`, keeping ignored output.
 * @returns True only when a fresh read shows that branch and commit with a clean status.
 */
async function restoreCleanCommit(
  worktree: string,
  branch: string,
  head: string,
): Promise<boolean> {
  try {
    await forceRestore(worktree, branch, head)
    return await checkoutAt(worktree, { branch, head })
  } catch {
    return false
  }
}

/**
 * Fold a restored sweep mutation into the gate results exactly once. A gate
 * that changed the checkout already failed itself, so its result only gains
 * the restoration notice (its fingerprint is kept, so a repeat stays
 * terminal); the sweep-wide result is appended only for a change that no
 * executed gate was charged with, which still fails the sweep closed.
 */
function withGateMutation(results: GateResult[], mutation: GateResult): GateResult[] {
  const failed = results.at(-1)
  if (!failed || failed.passed) {
    return [...results, mutation]
  }
  return [
    ...results.slice(0, -1),
    { ...failed, output: `${failed.output}\n${DISCARDED_BYPRODUCTS}` },
  ]
}

export { gateCheckoutMutation, repairedGateRecord, withGateMutation }
