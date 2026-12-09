/** What the unrestored-checkout suites share: a read-only role's stray edit and a host that cannot undo it. */
import { spyOn } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { CheckoutState } from "@makina/core/checkoutSnapshot.ts"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import type { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { gitOk } from "@makina/core/git.ts"
import { PLAN_SLUG } from "./factoryE2eConflictHelpers.ts"
import { planCheckout, REQUIRED_FILE } from "./factoryE2eCorrectionHelpers.ts"
import type { Harness } from "./factoryE2eHarness.ts"
import { checkoutOf, verdictReply } from "./factoryE2eScripts.ts"

const snapshotModule = await import("@makina/core/checkoutSnapshot.ts")

/** The file a read-only role leaves behind against its rule. */
const STRAY_FILE = "stray-read-only-edit.txt"

/** A read-only role's whole violation: one new file in the checkout it was only to read. */
async function leaveStrayFile(checkout: string): Promise<void> {
  await writeFile(join(checkout, STRAY_FILE), "an edit a read-only role must not make\n")
}

/**
 * Run `h` on a host that cannot return a checkout to its snapshot: every restore moves the
 * checkout back to the pinned commit, leaves what is untracked there and reports its failure.
 */
function runUnrestorable(h: Harness): Promise<string> {
  return runWithRestore(h, async (worktree, before) => {
    await gitOk(worktree, ["reset", "--hard", before.head])
    return false
  })
}

/** Run `h` on a host whose every restore of a checkout fails before it changes anything. */
function runWithoutRestore(h: Harness): Promise<string> {
  return runWithRestore(h, () => Promise.resolve(false))
}

/** Run `h` with `restore` in place of the host's restore of a checkout, which the run's end puts back. */
async function runWithRestore(
  h: Harness,
  restore: (worktree: string, before: CheckoutState) => Promise<boolean>,
): Promise<string> {
  const stub = spyOn(snapshotModule, "restoreCheckout").mockImplementation(restore)
  try {
    return await h.run()
  } finally {
    stub.mockRestore()
  }
}

/** A task reviewer that leaves a stray file on the review numbered `violating`, and accepts every time. */
function strayOnReview(violating: number): (input: { prompt: string }) => Promise<string> {
  let reviews = 0
  return async ({ prompt }) => {
    reviews += 1
    if (reviews === violating) {
      await leaveStrayFile(checkoutOf(prompt))
    }
    return verdictReply("ACCEPT")
  }
}

/** Why the host of {@link unstoppableSession} cannot stop the session. */
const UNSTOPPABLE = "the consultation does not stop"

/**
 * Make `h` a host that cannot confirm the stop of the first role session whose title starts with
 * `titleLead`; every later session stops as usual.
 * @returns The id of the session it refused to stop, once it has.
 */
function unstoppableSession(h: Harness, titleLead: string): () => string | undefined {
  const interrupt = h.api.interrupt.bind(h.api)
  let refused: string | undefined
  h.api.interrupt = (input: { [SESSION_ID_FIELD]: string }): Promise<unknown> => {
    const first = h.api.created.findIndex((entry) => String(entry.title).startsWith(titleLead))
    if (input.sessionID !== `child-${first + 1}`) {
      return interrupt(input)
    }
    refused = input.sessionID
    return Promise.reject(new Error(UNSTOPPABLE))
  }
  return () => refused
}

/** A host that cannot confirm the stop of an architect consultation's session. */
function unstoppableConsultation(h: Harness): () => string | undefined {
  return unstoppableSession(h, "Architect consultation:")
}

/** A host that cannot confirm the stop of the first task reviewer's session of a run on the task `file`. */
function unstoppableReviewer(h: Harness, file: string): () => string | undefined {
  return unstoppableSession(h, `Reviewer: ${file}`)
}

/** Every path the commits of `ref` ever held, so a file committed and later removed still counts. */
function everCommitted(h: Harness, ref: string): Promise<string> {
  return gitOk(h.root, ["log", "--format=", "--name-only", ref])
}

/** The plan branch of the fixture run. */
const PLAN_BRANCH = `plan/${PLAN_SLUG}`

/** A correction reviewer's rejection, so a run keeps no correction of its own. */
function rejectCorrection(): string {
  return verdictReply("REJECT", [
    { title: "The correction is wrong", severity: "blocker", file: `${REQUIRED_FILE}:1` },
  ])
}

/** What a run that discarded an unaccepted correction keeps of it: nothing. */
const NOTHING_KEPT = { uncommitted: "", committed: [] as string[], recorded: false }

/**
 * What is left of a correction no review accepted: the plan checkout's uncommitted changes, the
 * commits of the plan branch and the base that ever held the stray file or the correction's file,
 * and whether the checkpoint still records the correction.
 */
async function keptOfCorrection(h: Harness): Promise<typeof NOTHING_KEPT> {
  const paths = `${await everCommitted(h, PLAN_BRANCH)}\n${await everCommitted(h, "main")}`
  return {
    uncommitted: await gitOk(planCheckout(h), ["status", "--porcelain"]),
    committed: paths.split("\n").filter((path) => path === STRAY_FILE || path === REQUIRED_FILE),
    recorded: (await loadCheckpoint(h.root, PLAN_SLUG))?.planCorrection !== undefined,
  }
}

export {
  everCommitted,
  keptOfCorrection,
  leaveStrayFile,
  NOTHING_KEPT,
  PLAN_BRANCH,
  rejectCorrection,
  runUnrestorable,
  runWithoutRestore,
  STRAY_FILE,
  strayOnReview,
  UNSTOPPABLE,
  unstoppableConsultation,
  unstoppableReviewer,
}
